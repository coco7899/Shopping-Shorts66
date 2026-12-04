import json
import math
import re
import subprocess
import sys
import tempfile
from itertools import groupby
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont


def color_with_opacity(value, opacity):
    if not re.fullmatch(r"#[A-Fa-f0-9]{6}", value):
        raise ValueError("Invalid text effect color")
    rgb = tuple(int(value[index:index + 2], 16) for index in (1, 3, 5))
    return (*rgb, round(255 * max(0, min(100, opacity)) / 100))


def object_scale(item, axis="scale"):
    scale = item.get(axis, item.get("scale", 1))
    if not 0.25 <= scale <= 4:
        raise ValueError("Invalid object scale")
    return scale


def draw_sticker(artwork, item, image_path=None):
    width = round(item.get("width", item.get("size", 0)))
    height = round(item.get("height", item.get("size", 0)))
    shape = item["shape"]
    max_width, max_height = (1090, 2000) if shape in ("rectangle", "image") else (480, 480)
    minimum = 1 if shape == "image" else 16
    if not (minimum <= width <= max_width and minimum <= height <= max_height):
        raise ValueError("Invalid sticker size")
    left = round(item["x"] * 7.2 - width / 2)
    top = round(item["y"] * 12.8 - height / 2)
    if shape == "image":
        with Image.open(image_path, formats=["PNG"]) as source:
            resized = source.convert("RGBA").resize((width, height), Image.Resampling.LANCZOS)
        artwork.alpha_composite(resized, (left, top))
        return
    color = item["color"]
    if not re.fullmatch(r"#[A-Fa-f0-9]{6}", color):
        raise ValueError("Invalid sticker color")
    draw = ImageDraw.Draw(artwork)
    bounds = (left, top, left + width - 1, top + height - 1)
    if shape == "rectangle":
        draw.rectangle(bounds, fill=color)
    elif shape == "circle":
        draw.ellipse(bounds, fill=color)
    else:
        points = [(0.5, 0), (0.65, 0.34), (1, 0.38), (0.74, 0.64), (0.81, 1),
                  (0.5, 0.81), (0.19, 1), (0.26, 0.64), (0, 0.38), (0.35, 0.34)]
        draw.polygon([(left + x * (width - 1), top + y * (height - 1)) for x, y in points], fill=color)


def draw_text(item, font_file, destination):
    canvas = Image.new("RGBA", (720, 1280))
    lines = item["text"].splitlines() or [""]
    draw = ImageDraw.Draw(canvas)
    size = round(item["size"])
    font = ImageFont.truetype(font_file, size)
    width = max(draw.textlength(line, font=font) for line in lines)
    if width > 660:
        font = ImageFont.truetype(font_file, max(1, int(size * 660 / width)))
    scale = object_scale(item)
    if scale != 1:
        font = font.font_variant(size=max(1, round(font.size * scale)))
    gap = font.size * 1.22
    center = item["y"] * 12.8
    center_x = item.get("x", 50) * 7.2
    positions = [(center_x, center + (index - (len(lines) - 1) / 2) * gap) for index in range(len(lines))]
    anchor = {"left": "lm", "center": "mm", "right": "rm"}[item.get("align", "center")]
    style = item["style"]
    stroke_width = item.get("strokeWidth", 4) if item.get("strokeEnabled", style in ("outline", "glow")) else 0
    outline = max(1, int(stroke_width * scale / 2 + .5)) if stroke_width > 0 else 0
    bold_radius = max(1, int(font.size * .04 + .5)) if item.get("bold") else 0
    angle = math.radians(float(item.get("shadowAngle", 90)) % 360)
    shadow_x, shadow_y = math.cos(angle) * 3 * scale, math.sin(angle) * 3 * scale
    effects = (("glow", "#ffc027", 0, 0, 8),
               ("shadow", "#000000", shadow_x, shadow_y, 5))
    for name, color, offset_x, offset_y, blur in effects:
        if not item.get(name + "Enabled", style == name):
            continue
        legacy_color = item.get("effectColor", color) if style == name else color
        effect_color = color_with_opacity(item.get(name + "Color", legacy_color), item.get(name + "Opacity", 100))
        shadow = Image.new("RGBA", canvas.size)
        shadow_draw = ImageDraw.Draw(shadow)
        for (x, y), line in zip(positions, lines):
            shadow_draw.text((x + offset_x, y + offset_y), line, anchor=anchor, font=font,
                             fill=effect_color, stroke_width=int(5 * scale + .5) + bold_radius)
        canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(blur * scale)))
    for position, line in zip(positions, lines):
        if outline:
            draw.text(position, line, anchor=anchor, font=font, fill=item["color"], stroke_width=outline + bold_radius,
                      stroke_fill=color_with_opacity(item.get("strokeColor", "#38230c"), item.get("strokeOpacity", 100)))
        if bold_radius or not outline:
            draw.text(position, line, anchor=anchor, font=font, fill=item["color"], stroke_width=bold_radius,
                      stroke_fill=item["color"])
    canvas.save(destination)


def artwork_layers(edit, files, graphics, duration, scratch):
    layers = [(kind, item) for key, kind in (("design", "design"), ("stickers", "sticker"), ("texts", "text"))
              for item in edit.get(key, [])]
    ordered = sorted(enumerate(layers), key=lambda pair: pair[1][1].get("z", pair[0]))
    visible = [(kind, item) for _, (kind, item) in ordered
               if (kind != "text" or item["text"].strip()) and (item.get("persistent") or item.get("start", 0) < duration)]

    def individual(layer):
        kind, item = layer
        return kind == "text" or (kind == "sticker" and "end" in item)

    for batch, (separate, items) in enumerate(groupby(visible, key=individual)):
        if separate:
            for index, (kind, item) in enumerate(items):
                png = scratch / f"layer-{batch}-{index}.png"
                if kind == "text":
                    draw_text(item, files[item["font"]], png)
                else:
                    artwork = Image.new("RGBA", (720, 1280))
                    image_path = files[item["imageId"]] if item["shape"] == "image" else None
                    draw_sticker(artwork, item, image_path)
                    artwork.save(png)
                enable = "" if item.get("persistent") else f":enable='gte(t,{item['start']})*lt(t,{item['end']})'"
                yield png, enable
            continue
        artwork = Image.new("RGBA", (720, 1280))
        for kind, item in items:
            if kind == "sticker":
                image_path = files[item["imageId"]] if item["shape"] == "image" else None
                draw_sticker(artwork, item, image_path)
                continue
            asset = graphics[item["id"]]
            size = (max(1, round(asset["width"] * object_scale(item, "scaleX"))),
                    max(1, round(asset["height"] * object_scale(item, "scaleY"))))
            left = round(item["x"] * 7.2 - size[0] / 2)
            top = round(item["y"] * 12.8 - size[1] / 2)
            with Image.open(files[item["id"]]) as layer:
                picture = layer.convert("RGBA")
                if picture.size != size:
                    picture = picture.resize(size, Image.Resampling.LANCZOS)
                artwork.alpha_composite(picture, (left, top))
        png = scratch / f"design-{batch}.png"
        artwork.save(png)
        yield png, ""


def render(job, scratch):
    edit = job["edit"]
    files = job["files"]
    command = [job["ffmpeg"], "-hide_banner", "-loglevel", "error", "-nostdin", "-n",
               "-filter_complex_threads", "1"]
    filters = []
    cuts = edit["cuts"]
    video_top = job.get("videoTop", 0)
    framing = f"scale=720:{1280 - video_top}"
    if video_top:
        framing += f",pad=720:1280:0:{video_top}:color=0x111827"
    frame_counts = [max(1, round((cut["out"] - cut["in"]) * 30)) for cut in cuts]
    duration = sum(frame_counts) / 30
    for index, (cut, frames) in enumerate(zip(cuts, frame_counts)):
        command.extend(["-ss", str(cut["in"]), "-i", files[cut["id"]]])
        filters.append(f"[{index}:v]{framing},setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=0.2,"
                       f"trim=end_frame={frames},setpts=PTS-STARTPTS[v{index}]")
    sources = "".join(f"[v{index}]" for index in range(len(cuts)))
    color = edit["color"]
    tint = color.get("tint")
    if tint and not re.fullmatch(r"#[A-Fa-f0-9]{6}", tint):
        raise ValueError("Invalid video tint")
    tint_filter = f",drawbox=x=0:y=318:w=720:h=962:color={tint}@0.17:t=fill" if tint else ""
    filters.append(f"{sources}concat=n={len(cuts)}:v=1:a=0,"
                   f"eq=brightness={(color['brightness']-1)*0.35}:"
                   f"contrast={color['contrast']}:saturation={color['saturation']}{tint_filter}[base]")
    input_index = len(cuts)
    video = "base"
    graphics = {asset["id"]: asset for asset in job.get("graphics", [])}
    for index, (png, enable) in enumerate(artwork_layers(edit, files, graphics, duration, scratch)):
        command.extend(["-i", str(png)])
        output = f"layer{index}"
        filters.append(f"[{video}][{input_index}:v]overlay=0:0{enable}[{output}]")
        video = output
        input_index += 1

    audio_clips = [clip for clip in edit["audio"] if clip["at"] < duration]
    effect_clips = [clip for clip in edit.get("effects", []) if clip["at"] < duration and clip["gain"] > 0]
    mixer = edit.get("mixer", {})
    master = mixer.get("master", 1)
    voice_gain = mixer.get("voice", 1) * master
    effect_gain = mixer.get("effects", 1) * master
    audio_sources = ["[bed]"]
    filters.append(f"anullsrc=r=48000:cl=mono,atrim=duration={duration}[bed]")
    if audio_clips:
        command.extend(["-i", files["voice"]])
        filters.append(f"[{input_index}:a]asplit={len(audio_clips)}" +
                       "".join(f"[src{i}]" for i in range(len(audio_clips))))
        for index, clip in enumerate(audio_clips):
            filters.append(f"[src{index}]atrim=start={clip['in']}:end={clip['out']},asetpts=PTS-STARTPTS,"
                           f"volume={clip['gain'] * voice_gain},aresample=48000,adelay={round(clip['at']*1000)}:all=1[a{index}]")
            audio_sources.append(f"[a{index}]")
        input_index += 1
    effect_inputs = {}
    for clip in effect_clips:
        if clip["id"] not in effect_inputs:
            effect_inputs[clip["id"]] = input_index
            command.extend(["-i", files[clip["id"]]])
            input_index += 1
    for index, clip in enumerate(effect_clips):
        filters.append(f"[{effect_inputs[clip['id']]}:a]asetpts=PTS-STARTPTS,volume={clip['gain'] * effect_gain},"
                       f"aformat=sample_rates=48000:channel_layouts=mono,adelay={round(clip['at']*1000)}:all=1[sfx{index}]")
        audio_sources.append(f"[sfx{index}]")
    if len(audio_sources) > 1:
        limiter = ",alimiter=limit=0.96:level=false:latency=true" if effect_clips else ""
        filters.append(f"{''.join(audio_sources)}amix=inputs={len(audio_sources)}:duration=first:normalize=0{limiter}[audio]")
    else:
        filters.append("[bed]anull[audio]")
    target = Path(job["output"])
    intermediate = scratch / "export.mp4"
    command.extend(["-filter_complex", ";".join(filters), "-map", f"[{video}]", "-map", "[audio]",
                    "-t", str(duration), "-c:v", "libx264", "-preset", "fast", "-crf", "19",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
                    str(intermediate)])
    subprocess.run(command, check=True)
    intermediate.rename(target)


if __name__ == "__main__":
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="mini-", dir=Path(plan["output"]).parent) as temp:
        render(plan, Path(temp))
