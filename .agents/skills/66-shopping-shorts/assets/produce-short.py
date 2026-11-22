import asyncio
import importlib.util
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path


VOICES = {
    "인준": ("ko-KR-InJoonNeural", "+5%", "+1Hz"),
    "현수 경쾌한 톤": ("ko-KR-HyunsuMultilingualNeural", "+7%", "+1Hz"),
    "에이바": ("en-US-AvaMultilingualNeural", "+6%", "+1Hz"),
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


def produce(job, scratch):
    ff = job["ffmpeg"]
    for cut in job["sourceCuts"]:
        video = scratch / (cut["id"] + ".mp4")
        frames = round(cut["length"] * 30)
        ratio = cut["length"] / cut["duration"]
        run(ff, "-ss", cut["start"], "-i", cut["source"], "-vf",
            f"trim=duration={cut['duration']},setpts={ratio:.8f}*(PTS-STARTPTS),fps=30,"
            f"tpad=stop_mode=clone:stop_duration=0.3,{cut['framing']},setsar=1",
            "-an", "-frames:v", frames, "-c:v", "libx264", "-preset", "fast",
            "-crf", 18, "-pix_fmt", "yuv420p", video)
        video.replace(job["files"][cut["id"]])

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

    spec = importlib.util.spec_from_file_location("mini_render", Path(__file__).with_name("mini-render.py"))
    renderer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(renderer)
    renderer.render(job, scratch)
    run(ff, "-xerror", "-i", job["output"], "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-")
    for index, fraction in enumerate((0.07, 0.51, 0.91)):
        target = job["cover"] if index == 0 else scratch.parent / f"검수-{index}.jpg"
        run(ff, "-ss", job["duration"] * fraction, "-i", job["output"], "-frames:v", 1, "-q:v", 2, target)


if __name__ == "__main__":
    task = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="produce-", dir=Path(task["output"]).parent) as temp:
        produce(task, Path(temp))
