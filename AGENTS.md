# 66 쇼핑쇼츠 사용 규칙

- 채팅에 `66`만 입력하면 [66-shopping-shorts 스킬](.agents/skills/66-shopping-shorts/SKILL.md)의 [진행현황표 다시 열기](.agents/skills/66-shopping-shorts/references/editor.md#66으로-진행현황표-다시-열기)를 실행한다. 같은 작업 세션을 사용하고 진행 상태와 편집 내용을 유지한다.
- 단독 `66`의 첫 작업 호출에서 [빠른 열기 도우미](.agents/skills/66-shopping-shorts/scripts/ensure-editor.ps1)를 `-ChatId $env:CODEX_THREAD_ID`로 한 번 실행한다. 현재 오른쪽 탭 주소가 있으면 `-CurrentUrl`로 전달한다. `reuseTab`이 참이고 주소가 같으면 그 탭을 그대로 쓰고, 그 외에는 반환된 `url`을 오른쪽 패널에서 연다. 도우미 결과에 `requiresVoiceRuntime: true`가 있으면 같은 인수로 음성 서비스 연결이 가능한 Windows 환경(`sandbox_permissions: "require_escalated"`)에서 다시 실행하고, 두 번째 결과의 `url`을 연다.
