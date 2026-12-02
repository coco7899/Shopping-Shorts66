# 66 쇼핑쇼츠

샤오홍슈의 상품 영상이나 셀럽의 제품 사용 영상으로 쇼핑 쇼츠를 만드는 Codex 스킬과 Windows용 로컬 편집기입니다. 대본 검수, 영상편집, MP4 내보내기, Instagram·TikTok 게시를 이어서 사용할 수 있습니다.

## 다른 Windows PC에서 시작하기

1. GitHub에 로그인하고 이 저장소에 접근할 수 있는 계정으로 **Code → Download ZIP**을 눌러 압축을 풉니다. Git을 쓰는 경우에는 `git clone https://github.com/coco7899/Shopping-Shorts66.git`으로 내려받을 수 있습니다.
2. 파일 탐색기에서 압축을 푼 폴더를 확인합니다. 프로젝트 최상위에 `.agents` 폴더와 이 README가 있어야 합니다.
3. Windows에 Node.js 22 이상을 준비합니다. 영상을 만들거나 내보내려면 Python과 FFmpeg도 필요합니다. 자세한 설정은 [편집기 사용 안내](.agents/skills/66-shopping-shorts/references/editor.md#다른-사람이-자기-windows-pc에서-사용하기)를 참고하세요.
4. 내려받은 폴더를 Codex 프로젝트로 열고 새 채팅에서 `$66-shopping-shorts`를 실행합니다.
5. 편집기를 처음 열면 **LALA 쇼핑쇼츠 사용 안내**를 읽고 **확인했어요**를 누릅니다. 확인 내역은 이 프로젝트에 저장됩니다.
6. 편집기 1단계에서 **샤오홍슈로 진행**이나 **셀럽제품으로 진행**을 고릅니다. 셀럽제품은 같은 채팅에 제품 사용 영상과 상세 영상, 상품 링크를 첨부합니다.

작업 중 채팅에 `66`만 입력하면 현재 작업의 단계별 진행현황을 다시 열 수 있습니다.

기본 효과음 36개와 G마켓 산스 Bold, 디자인 참고 이미지는 저장소에 포함됩니다. 영상편집에서 **효과음**을 펼치면 바로 미리듣거나 타임라인에 추가할 수 있습니다.

## 본인 Instagram과 TikTok 연결하기

1. 본인 Zernio 계정에 로그인하고 **Connections**에서 Instagram 프로 계정과 TikTok 계정을 연결합니다.
2. **API Keys → Create key**에서 **Read and write** 키를 발급받습니다.
3. 편집기의 **SNS 게시 → 계정 연결 설정**에 본인 키를 붙여넣고 **연결 저장**을 누릅니다.
4. 완성 영상과 게시 문구를 확인하고 계정을 선택합니다. 필수 항목을 체크한 뒤 **백그라운드 게시**를 누르면 채널별 진행 상태를 확인할 수 있습니다.

작업 세션과 API 키는 PC의 프로젝트 폴더에 별도로 저장됩니다. 다른 PC에서는 본인 키를 다시 입력합니다.

- [스킬 설명](.agents/skills/66-shopping-shorts/SKILL.md)
- [쇼츠 편집기와 게시 안내](.agents/skills/66-shopping-shorts/references/editor.md)
