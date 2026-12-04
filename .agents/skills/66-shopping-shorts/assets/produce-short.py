import asyncio
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import wave
from pathlib import Path


VOICES = {
    "인준": ("ko-KR-InJoonNeural", "+5%", "+1Hz"),
    "현수 경쾌한 톤": ("ko-KR-HyunsuMultilingualNeural", "+7%", "+1Hz"),
    "에이바": ("en-US-AvaMultilingualNeural", "-3%", "-2Hz"),
    "엠마": ("en-US-EmmaMultilingualNeural", "+5%", "+0Hz"),
    "비비엔": ("fr-FR-VivienneMultilingualNeural", "+5%", "+1Hz"),
    "현수 기본 톤": ("ko-KR-HyunsuMultilingualNeural", "+3%", "+0Hz"),
}


async def synthesize(rows, voice, scratch, dependencies):
    if dependencies:
        sys.path.insert(0, dependencies)
    import edge_tts

    async def segment(index, row):
        target = scratch / f"voice-{index}.mp3"
        name, rate, pitch = VOICES[voice]
        await asyncio.wait_for(edge_tts.Communicate(row["line"], name, rate=rate, pitch=pitch)
                               .save(str(target)), timeout=35)

    await asyncio.gather(*(segment(index, row) for index, row in enumerate(rows)))


def run(ff, *args):
    subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *map(str, args)], check=True)



SILENCE_DB = -36
MAX_PAUSE = .5
PAUSE_TARGET = .39


def silence_ranges(ff, source):
    result = subprocess.run(
        [ff, "-hide_banner", "-nostdin", "-i", str(source), "-vn",
         "-af", f"silencedetect=noise={SILENCE_DB}dB:d=0.25", "-f", "null", "-"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", check=True,
    )
    starts = re.findall(r"silence_start: ([-\d.]+)", result.stderr)
    ends = re.findall(r"silence_end: ([-\d.]+)", result.stderr)
    return list(zip(map(float, starts), map(float, ends), strict=True))


def adjust_narration_pauses(ff, job):
    voice = job["files"]["voice"]
    rows = job["rows"]
    gaps = silence_ranges(ff, voice)
    with wave.open(voice, "rb") as audio:
        params = audio.getparams()
        pcm = audio.readframes(params.nframes)
    if (params.nchannels, params.sampwidth, params.framerate) != (1, 2, 48000):
        raise ValueError("음성 파일 형식을 확인해 주세요.")

    def offset(time):
        return round(time * params.framerate) * params.sampwidth

    adjusted = bytearray()
    captions = [item for item in job["edit"]["texts"] if not item["persistent"]]
    for index, row in enumerate(rows):
        start, end = row["start"], row["end"]
        last = index == len(rows) - 1
        boundary = next(((a, b) for a, b in gaps if start < a < end and b >= end - (.15 if last else .001)), None)
        speech_end = min(boundary[0] + .025, end) if boundary else end
        internal = [(a + .15, b - .15) for a, b in gaps
                    if start + .08 < a < b < speech_end - .04 and b - a > .44]
        extra = 0
        if boundary and not last and boundary[1] - boundary[0] > .44:
            extra = boundary[1] - boundary[0] - PAUSE_TARGET
        if not internal and not extra:
            adjusted.extend(pcm[offset(start):offset(end)])
            continue

        keep_lead = start + .06
        target_end = speech_end + extra
        removed = sum(b - a for a, b in internal)
        active = speech_end - keep_lead - removed
        target = target_end - keep_lead
        if target <= 0 or active < .70 * target or target_end > end:
            raise ValueError(f"{index + 1}번째 내레이션 뒤에 긴 쉼이 있어요. 장면 시간을 줄이거나 대사를 더 넣어 주세요.")
        rate = active / target

        fragments = []
        left = keep_lead
        for a, b in internal:
            fragments.append(pcm[offset(left):offset(a)])
            left = b
        fragments.append(pcm[offset(left):offset(speech_end)])
        result = subprocess.run(
            [ff, "-v", "error", "-nostdin", "-f", "s16le", "-ar", "48000", "-ac", "1",
             "-i", "pipe:0", "-af", f"atempo={rate:.10f}", "-f", "s16le", "pipe:1"],
            input=b"".join(fragments), capture_output=True, check=True,
        )
        count = offset(end) - offset(start)
        section = pcm[offset(start):offset(keep_lead)] + result.stdout
        adjusted.extend(section[:count].ljust(count, b"\0"))

        def retime(t):
            if not keep_lead < t < end:
                return t
            elapsed = t - keep_lead - sum(max(0, min(t, b) - a) for a, b in internal)
            return round(min(end - .03, keep_lead + elapsed / rate), 3)

        row_captions = [item for item in captions if start <= item["start"] < end]
        times = [(retime(item["start"]), retime(item["end"])) for item in row_captions]
        if all(a < b for a, b in times):
            for item, (a, b) in zip(row_captions, times, strict=True):
                item["start"], item["end"] = a, b

    if adjusted != pcm:
        if len(adjusted) != len(pcm):
            raise RuntimeError("The adjusted narration must match the video duration.")
        with wave.open(voice, "wb") as audio:
            audio.setparams(params)
            audio.writeframes(adjusted)


def verify_narration_pauses(ff, output, duration):
    for start, end in silence_ranges(ff, output):
        # Opening and closing padding are outside the narration.
        if start > .03 and end < duration - .15 and end - start >= MAX_PAUSE:
            raise ValueError(f"문장 사이 쉼이 {end - start:.2f}초예요. {start:.1f}초 부근 대사나 구간 길이를 조정해 주세요.")


def produce(job, scratch):
    ff = job["ffmpeg"]
    cleaner_script = Path(__file__).with_name("chinese-overlays.py")
    cleaner_spec = importlib.util.spec_from_file_location("chinese_overlays", cleaner_script)
    cleaner_module = importlib.util.module_from_spec(cleaner_spec)
    cleaner_spec.loader.exec_module(cleaner_module)
    cleaner = cleaner_module.ChineseOverlayCleaner(job.get("ocrDependencies"))
    text_report = {}
    for cut in job["sourceCuts"]:
        video = scratch / (cut["id"] + ".mp4")
        frames = round(cut["length"] * 30)
        ratio = cut["length"] / cut["duration"]
        run(ff, "-ss", cut["start"], "-i", cut["source"], "-vf",
            f"trim=duration={cut['duration']},setpts={ratio:.8f}*(PTS-STARTPTS),fps=30,"
            f"tpad=stop_mode=clone:stop_duration=0.3,{cut['framing']},setsar=1",
            "-an", "-frames:v", frames, "-c:v", "libx264", "-preset", "fast",
            "-crf", 18, "-pix_fmt", "yuv420p", video)
        text_report[cut["id"]] = cleaner.clean(ff, video)
        video.replace(job["files"][cut["id"]])
    report = Path(job["output"]).with_name("중국어문구검수.json")
    report.write_text(json.dumps(text_report, indent=2), encoding="utf-8")

    if job["edit"]["audio"]:
        rows = job["rows"]
        asyncio.run(synthesize(rows, job["voiceName"], scratch, job.get("voiceDependencies")))
        parts = []
        for index, row in enumerate(rows):
            voice = scratch / f"voice-{index}.mp3"
            decoded = scratch / f"decoded-{index}.wav"
            part = scratch / f"part-{index}.wav"
            run(ff, "-i", voice, "-ar", 48000, "-ac", 1, decoded)
            with wave.open(str(decoded)) as audio:
                spoken = audio.getnframes() / audio.getframerate()
            rate = max(1, spoken / (row["duration"] - 0.10))
            if rate > 1.3:
                raise ValueError(f"{index + 1}번째 내레이션이 구간보다 깁니다. 대사를 줄이거나 시간을 늘려 주세요.")
            run(ff, "-i", decoded, "-af",
                f"atempo={rate:.6f},adelay=60,apad,atrim=duration={row['duration']}",
                "-ar", 48000, "-ac", 1, part)
            parts.append(f"file '{part.name}'\n")
        playlist = scratch / "audio.txt"
        playlist.write_text("".join(parts), encoding="ascii")
        run(ff, "-f", "concat", "-safe", 0, "-i", playlist, "-af",
            "loudnorm=I=-16:TP=-2:LRA=7", "-ar", 48000, "-ac", 1, job["files"]["voice"])
        adjust_narration_pauses(ff, job)

    spec = importlib.util.spec_from_file_location("mini_render", Path(__file__).with_name("mini-render.py"))
    renderer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(renderer)
    renderer.render(job, scratch)
    run(ff, "-xerror", "-i", job["output"], "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-")
    if job["edit"]["audio"]:
        verify_narration_pauses(ff, job["output"], job["duration"])
    for index, fraction in enumerate((0.07, 0.51, 0.91)):
        target = job["cover"] if index == 0 else scratch.parent / f"검수-{index}.jpg"
        run(ff, "-ss", job["duration"] * fraction, "-i", job["output"], "-frames:v", 1, "-q:v", 2, target)


if __name__ == "__main__":
    task = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="produce-", dir=Path(task["output"]).parent) as temp:
        produce(task, Path(temp))
    Path(sys.argv[1]).write_text(json.dumps(task, ensure_ascii=False), encoding="utf-8")
