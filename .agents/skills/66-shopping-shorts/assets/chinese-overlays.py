"""Find and obscure recognized Chinese overlays in the prepared source clips."""

from contextlib import contextmanager
import math
import re
import subprocess
import sys


HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]")
SAMPLE_EVERY = 3


def chinese_text(text, confidence):
    count = len(HAN.findall(text))
    return (count >= 2 and confidence >= .55) or (count == 1 and confidence >= .85)


class ChineseOverlayCleaner:
    def __init__(self, dependencies=None):
        if dependencies:
            # Prefer packages installed for the running Python over the legacy OCR folder.
            sys.path.append(dependencies)
        try:
            import cv2
            import numpy
            from rapidocr_onnxruntime import RapidOCR

            cv2.setNumThreads(2)
            self.cv = cv2
            self.np = numpy
            self.ocr = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1,
                                det_limit_side_len=768, det_limit_type="max", text_score=.55)
        except (ImportError, OSError, AttributeError) as error:
            raise ValueError("중국어 문구 인식기를 열 수 없어요. 편집기의 Python에 "
                             "rapidocr-onnxruntime==1.4.4를 설치한 뒤 다시 시도해 주세요.") from error

    def boxes(self, frame):
        height, width = frame.shape[:2]
        result, _ = self.ocr(frame, use_cls=False)
        for polygon, text, score in result or ():
            if not chinese_text(text, float(score)):
                continue
            xs, ys = zip(*polygon)
            margin = max(4, min(14, math.ceil((max(ys) - min(ys)) * .22)))
            yield (max(0, math.floor(min(xs)) - margin),
                   max(0, math.floor(min(ys)) - margin),
                   min(width, math.ceil(max(xs)) + margin),
                   min(height, math.ceil(max(ys)) + margin))

    @contextmanager
    def frames(self, ff, video, width, height):
        command = [ff, "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2",
                   "-i", str(video), "-map", "0:v:0", "-f", "rawvideo",
                   "-pix_fmt", "bgr24", "-threads", "1", "pipe:1"]
        with subprocess.Popen(command, stdout=subprocess.PIPE) as reader:
            def decode():
                size = width * height * 3
                while samples := reader.stdout.read(size):
                    if len(samples) != size:
                        raise ValueError("중국어 문구를 확인하는 중 영상 프레임을 읽지 못했어요.")
                    yield self.np.frombuffer(samples, dtype=self.np.uint8).reshape(height, width, 3)
                if reader.wait():
                    raise subprocess.CalledProcessError(reader.returncode, reader.args)

            try:
                yield decode()
            finally:
                if reader.poll() is None:
                    reader.terminate()
                    reader.wait()

    def clean(self, ff, video):
        info = subprocess.run(
            [ff, "-hide_banner", "-nostdin", "-i", str(video), "-map", "0:v:0",
             "-frames:v", "0", "-f", "null", "-"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", check=True,
        )
        match = re.search(r"^\s*Stream #0:\d+.*Video:.*?,\s+(\d+)x(\d+)(?=[\s,])", info.stderr, re.MULTILINE)
        if not match:
            raise ValueError("중국어 문구를 확인하는 중 영상 크기를 읽지 못했어요.")
        width, height = map(int, match.groups())
        detections = {}
        sampled = 0
        last = None
        with self.frames(ff, video, width, height) as frames:
            for index, frame in enumerate(frames):
                last = (index, frame)
                if index % SAMPLE_EVERY == 0:
                    sampled += 1
                    if boxes := tuple(self.boxes(frame)):
                        detections[index] = boxes
        if last is None:
            raise ValueError("중국어 문구를 확인할 영상 프레임이 없어요.")
        index, frame = last
        if index % SAMPLE_EVERY:
            sampled += 1
            if boxes := tuple(self.boxes(frame)):
                detections[index] = boxes
        if detections:
            self.remove(ff, video, width, height, detections)
        return {"scanned_frames": sampled, "frames_with_chinese": len(detections)}

    def remove(self, ff, video, width, height, detections):
        masks = {}
        # Extend each detection to nearby frames, including text appearing between samples.
        for index, boxes in detections.items():
            for frame in range(max(0, index - SAMPLE_EVERY), index + SAMPLE_EVERY + 1):
                masks.setdefault(frame, set()).update(boxes)
        output = video.with_name(video.stem + "-text-clean.mp4")
        command = [ff, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "rawvideo",
                   "-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", "30", "-i", "pipe:0",
                   "-an", "-c:v", "libx264", "-threads", "2", "-preset", "fast", "-crf", "18",
                   "-pix_fmt", "yuv420p", str(output)]
        with self.frames(ff, video, width, height) as frames, subprocess.Popen(command, stdin=subprocess.PIPE) as writer:
            try:
                for index, frame in enumerate(frames):
                    if boxes := masks.get(index):
                        mask = self.np.zeros((height, width), dtype=self.np.uint8)
                        for x1, y1, x2, y2 in boxes:
                            mask[y1:y2, x1:x2] = 255
                        frame = self.cv.inpaint(frame, mask, 4, self.cv.INPAINT_TELEA)
                    writer.stdin.write(frame.tobytes())
                writer.stdin.close()
                if writer.wait():
                    raise subprocess.CalledProcessError(writer.returncode, writer.args)
            finally:
                if writer.poll() is None:
                    writer.terminate()
                    writer.wait()
        output.replace(video)
