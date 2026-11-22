# 목소리 미리듣기와 디자인 입력

제작이나 목소리 미리듣기 단계에서 아래 1~7번의 MP3·WAV를 **채팅에 직접 재생할 수 있는 미디어 요소로 표시**한다. 실제 파일을 확인하고 절대 경로로 Markdown 미디어 구문을 사용한다. 보조 [쇼핑쇼츠 첫 설정](../assets/쇼핑쇼츠_첫설정.html)의 요청문이나 채팅 답변으로 받은 선택을 실제 제작에 쓴다. 브라우저에 저장된 값은 설정 화면에서만 유지되며 Codex가 자동으로 읽지 않는다.

| 번호 | 목소리 | 합성 설정 | 미리듣기 |
| --- | --- | --- | --- |
| 1 | 인준 · 남성 | `ko-KR-InJoonNeural`, 속도 +5%, 음높이 +1Hz | [MP3](../assets/samples/shopping-injoon.mp3) |
| 2 | 현수 경쾌한 톤 · 남성 | `ko-KR-HyunsuMultilingualNeural`, 속도 +7%, 음높이 +1Hz | [MP3](../assets/samples/shopping-hyunsu-bright.mp3) |
| 3 | 에이바 · 여성 | `en-US-AvaMultilingualNeural`, 속도 +6%, 음높이 +1Hz | [MP3](../assets/samples/shopping-ava.mp3) |
| 4 | 엠마 · 여성 | `en-US-EmmaMultilingualNeural`, 속도 +5%, 음높이 +0Hz | [MP3](../assets/samples/shopping-emma.mp3) |
| 5 | 비비엔 · 여성 | `fr-FR-VivienneMultilingualNeural`, 속도 +5%, 음높이 +1Hz | [MP3](../assets/samples/shopping-vivienne.mp3) |
| 6 | 현수 기본 톤 · 남성 | `ko-KR-HyunsuMultilingualNeural`, 속도 +3%, 기본 음높이 | [MP3](../assets/samples/shopping-hyunsu-natural.mp3) |
| 7 | 중저음 여성 · Qwen | Qwen3-TTS VoiceDesign에서 만든 음성 | [WAV](../assets/samples/shopping-qwen-low.wav) |
| 8 | 음성 없이 | `none` | 영상과 화면 자막 중심 |

샘플 모두 같은 랩커터 두 문장을 읽는다. Edge-TTS는 사용자가 고른 행의 속도와 음높이를 본편의 기본으로 사용한다. 과거에 고른 번호와 이름을 함께 주면 이름과 해당 시기의 선택을 우선한다. 목소리별 발화 길이에 맞춰 **대본을 검수받기 전에** 길이를 조절한다.

7번과 같은 화자를 쓰려면 미리듣기 WAV를 Qwen3-TTS Base의 참조 음성으로 사용하고 참조 대사로 **“랩 자를 때 끝이 자꾸 붙죠? 손잡이를 옆으로 쓱 밀면 잘려요.”**를 지정한다. 새 본편의 짧은 음성을 먼저 들어보고 샘플과 음색을 비교한다. VoiceDesign 설명만 다시 입력하면 다른 음색이 나올 수 있다.

## 최근 저장한 디자인 재사용

- **영상편집 → 편집 저장**에서 가장 최근에 저장한 세션의 디자인을 자동 적용한다. 저장 시각을 기준으로 글꼴·색상·위치·크기, 그래픽, 스티커와 영상 색상 조정을 가져온다. 컷, 내레이션, 자막 문구와 상단 문구는 이번 작업에서 정한다. 목소리를 고르면 디자인을 다시 묻지 않고 영상·상품 확인을 시작한다.
- 이번 영상에 사용할 레퍼런스나 디자인을 사용자가 지정했다면 그 선택을 우선한다. 저장한 디자인도 지정한 디자인도 없으면 [기본 상단 CTA형](production.md)을 적용한다. 저장한 편집기 디자인을 바꾸고 싶으면 새 영상이 나온 뒤 영상편집에서 수정하고 **편집 저장**을 누른다.
