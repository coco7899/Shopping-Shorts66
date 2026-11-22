import argparse
import hashlib
import json
import math
import re
import sys
from pathlib import Path


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def resolve_file(folder, relative):
    file = (folder / relative).resolve(strict=True)
    if not file.is_relative_to(folder) or not file.is_file():
        raise ValueError(f"프로젝트 안의 파일이어야 합니다: {relative}")
    return file


def media_inputs(plan):
    return {clip["id"]: clip["file"] for clip in plan["clips"]} | {"voice": plan["voice"]}


def fingerprint(path, plan):
    files = [plan["master"], *media_inputs(plan).values()]
    return {"plan": digest(path), "files": {name: digest(resolve_file(path.parent, name)) for name in files}}


def apply_layers(plan, uris, builder):
    sys.path.insert(0, str(builder.resolve(strict=True) / "scripts"))
    from apply_materials import apply_audio, apply_text, apply_video
    from stdraft_builder import STDraftModel

    root = STDraftModel()
    if root.create_segment("draft", "DRAFT") or root.set_attribute(
        "draft", {"width": 720, "height": 1280, "ratio_type": "9:16"}
    ):
        raise ValueError("CapCut 세로 프로젝트를 초기화하지 못했습니다.")
    draft = root.dump()
    elapsed = 0
    for clip in plan["clips"]:
        if clip["start_ms"] != elapsed or clip["duration_ms"] <= 0:
            raise ValueError("영상 컷에 빈 구간 또는 겹침이 있습니다.")
        draft = apply_video(
            draft, source=uris[clip["id"]], start_ms=elapsed,
            duration_ms=clip["duration_ms"], volume=0, layer=0,
        )["draft"]
        elapsed += clip["duration_ms"]
    if elapsed != plan["duration_ms"]:
        raise ValueError("영상 컷의 전체 길이가 완성본과 다릅니다.")
    draft = apply_audio(
        draft, meta_type="SOUND", source=uris["voice"], start_ms=0, duration_ms=elapsed,
    )["draft"]

    for title in plan["headers"]:
        draft = place_text(apply_text, draft, title, 0, elapsed)

    previous_end = 0
    for caption in plan["captions"]:
        start, end = caption["start_ms"], caption["end_ms"]
        if not previous_end <= start < end <= elapsed:
            raise ValueError("자막 시간표에 겹치거나 영상 밖으로 나가는 구간이 있습니다.")
        draft = place_text(apply_text, draft, caption, start, end - start)
        previous_end = end
    validated = STDraftModel()
    if validated.restore(draft) != 0 or not validated.check()["valid"]:
        raise ValueError("생성한 CapCut 프로젝트의 최종 검증에 실패했습니다.")
    return draft


def capcut_text_style(element, require_original=False):
    original = element.get("source_font")
    mapped = element.get("capcut_style")
    if mapped is not None:
        if (not isinstance(mapped, dict) or not re.fullmatch(r"vimo://[0-9]+", str(mapped.get("font")))
                or type(mapped.get("font_size")) not in (int, float)
                or not math.isfinite(mapped["font_size"]) or mapped["font_size"] <= 0):
            raise ValueError("CapCut 스타일에는 확인된 글꼴 리소스와 양수 크기가 필요합니다.")
        return {"font": mapped["font"], "font_size": mapped["font_size"]}
    if original and require_original:
        raise ValueError(
            f"CapCut에서 {original['family']} {original['style']}의 같은 글꼴과 크기를 확인하지 못했습니다."
        )
    return {"font_size": element["font_size"]}


def place_text(apply_text, draft, element, start, duration):
    return apply_text(
        draft, content=element["text"], start_ms=start, duration_ms=duration,
        layout={"layer": element["layer"], "position_y": 1 - 2 * element["center_y"] / 1280},
        text_style={"alignment": 1, **capcut_text_style(element),
                    "text_color": element["color"]},
    )["draft"]


def upload_uris(path, plan, uploader_result):
    rows = uploader_result["results"]
    expected = media_inputs(plan)
    if len(rows) != len(expected) or {row["clientId"] for row in rows} != expected.keys():
        raise ValueError("업로드 결과의 영상·음성 항목이 전달 작업과 일치하지 않습니다.")
    uris = {}
    for row in rows:
        label = row["clientId"]
        if Path(row["file"]).resolve() != resolve_file(path.parent, expected[label]):
            raise ValueError(f"업로드 결과의 파일이 다릅니다: {label}")
        vid = row.get("vid", "")
        if not (row.get("success") and row.get("setPublic", {}).get("success")
                and re.fullmatch(r"[a-zA-Z0-9_-]+", vid)):
            raise ValueError(f"CapCut 연결에 실패한 미디어: {label}")
        uris[label] = f"vid://{vid}"
    return uris


def main():
    parser = argparse.ArgumentParser(description="승인받은 쇼츠를 CapCut 편집용 프로젝트로 준비합니다.")
    parser.add_argument("plan", type=Path)
    actions = parser.add_subparsers(dest="action", required=True)
    for mode in ("check", "build"):
        sub = actions.add_parser(mode)
        sub.add_argument("builder", type=Path)
        if mode == "build":
            sub.add_argument("upload_result", type=Path)
            sub.add_argument("output", type=Path)
    approve = actions.add_parser("approve")
    approve.add_argument("--review")
    actions.add_parser("review")
    actions.add_parser("upload-list")
    args = parser.parse_args()
    path = args.plan.resolve(strict=True)
    plan = read_json(path)
    approval = path.with_suffix(".approval.json")
    current = fingerprint(path, plan)
    review = hashlib.sha256(json.dumps(current, sort_keys=True).encode()).hexdigest()
    if args.action == "review":
        print(review)
        return
    if args.action == "approve":
        if args.review and args.review != review:
            parser.error("편집 소스가 바뀌었습니다. 최신 완성본을 다시 확인해 주세요.")
        if not approval.is_file() or read_json(approval) != current:
            write_json(approval, current)
        print("현재 완성본의 최종 전달 승인을 기록했습니다.")
        return
    if args.action == "check":
        fake_sources = {name: f"vid://validation_only_{index}" for index, name in enumerate(media_inputs(plan))}
        draft = apply_layers(plan, fake_sources, args.builder)
        print(json.dumps({"duration_ms": plan["duration_ms"], "segment_count": len(draft["segments"]) - 1}))
        return
    if not approval.is_file() or read_json(approval) != current:
        parser.error("현재 버전의 완성본에 대한 CapCut 전달 승인이 필요합니다.")
    try:
        for element in plan["headers"] + plan["captions"]:
            capcut_text_style(element, require_original=True)
    except ValueError as error:
        parser.exit(2, str(error) + "\n")
    if args.action == "upload-list":
        files = [{"client_id": key, "file": str(resolve_file(path.parent, value))}
                 for key, value in media_inputs(plan).items()]
        print(json.dumps(files, ensure_ascii=False))
        return
    uris = upload_uris(path, plan, read_json(args.upload_result))
    write_json(args.output, apply_layers(plan, uris, args.builder))


if __name__ == "__main__":
    main()
