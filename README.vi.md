```
████████╗██████╗ ██╗   ██╗███╗   ███╗███████╗    ╭────╮
╚══██╔══╝██╔══██╗██║   ██║████╗ ████║██╔════╝   ╱      ╲
   ██║   ██████╔╝██║   ██║██╔████╔██║█████╗     │      │
   ██║   ██╔══██╗██║   ██║██║╚██╔╝██║██╔══╝     ╲      ╱
   ██║   ██║  ██║╚██████╔╝██║ ╚═╝ ██║███████╗    ╰────╯╲
   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚══════╝           ╲╲
hook-enforced spec + TDD for Claude Code and Codex
```

# trume

[English](README.md) · **Tiếng Việt**

> Harness spec + TDD cho Claude Code và Codex, có hook giữ đúng luồng. Bạn chốt yêu cầu và duyệt plan. Agent triển khai theo plan.

trume đưa một ý tưởng, bộ tài liệu hoặc code có sẵn qua một luồng có kiểm tra:

```text
research → brainstorm → grill → spec → [design] → plan → duyệt → implement → evaluate → close
                                                                 test → code → refactor → review
```

Mọi tài liệu của từng bước nằm trong `trume/`. Hook Stop kiểm tra các thay đổi khi agent dừng. Khi test lỗi, hook gửi tối đa 20 dòng và lưu toàn bộ đầu ra thu được vào `.trume/last-test.log`. Hook dùng lại kết quả test đã xanh nếu fingerprint trùng khớp, và có thể bỏ qua test ở lượt chỉ đọc nếu xác nhận được project vẫn như đầu phiên. Hook cũng khóa test sau khi viết và chặn những thay đổi đi tắt.

---

## Vì sao dùng trume?

- **Trao đổi với agent.** Bạn nói muốn làm gì, trả lời các câu Grill khó, chọn giao diện khi cần, duyệt plan rồi nói "merge đi". Agent chạy các lệnh trume, viết spec, plan, test và code, đồng thời nhờ reviewer độc lập kiểm tra.
- **Test là luật.** Agent viết test đỏ trước, trume khóa test lại, rồi mới cho code. Khi Stop chạy test và có lỗi, agent nhận log lỗi để sửa tiếp.
- **Review độc lập.** Spec, baseline và code đều qua một reviewer chỉ đọc. Review fail 2 lần thì task bị khóa và báo cho bạn.
- **Không nịnh, sửa spec trước.** Brainstorm luôn ghi phản biện mạnh nhất cho phương án được chọn, và Grill nói lại phản biện đó khi bạn chọn. Đang code mà thấy REQ sai, agent dừng lại hỏi bạn, sửa spec, mở khóa test rồi mới sửa code.
- **Ít tốn token.** Tài liệu đầu vào được đọc một lần rồi tóm thành bản digest. Khi mở chat mới, chỉ cần nói “tiếp tục” để làm tiếp việc đang mở.
- **Đi theo repo.** Chế độ `vendor` copy cả runtime vào project, nên thành viên khác chỉ cần cài Node.

---

## Bắt đầu nhanh

Cần **Node.js 22** trở lên, **Git**, và **Claude Code** hoặc **Codex**.

**1. Cài trume.** Gói chưa có trên npm, nên script cài lấy từ nhánh `release` trên GitHub. Script dừng và báo khi thiếu Node.js 22+ hoặc Git, và cảnh báo khi có một `trume` khác đứng trước trên `PATH`.

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/anhtranhai835/trume/main/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/anhtranhai835/trume/main/install.ps1 | iex
```

Đặt `TRUME_REF` là nhánh `release` (mặc định) hoặc một commit trên nhánh đó để cố định phiên bản. Hoặc cài thẳng bằng npm:

```sh
npm install -g github:anhtranhai835/trume#release
trume --version
```

**2. Thiết lập project.** Vào thư mục gốc của project và chạy init. Chọn bằng phím mũi tên và Enter:

- **mode:** `idea` (mới có ý tưởng), `docs` (có tài liệu đặc tả), `inherit` (có code sẵn) hoặc `migration` (viết lại hệ cũ theo từng phần);
- **ngôn ngữ** agent dùng để nói chuyện với bạn;
- **kiểu cài:** `link` dùng trume đã cài global, còn `vendor` copy hết vào project;
- **CLI:** Claude Code, Codex hoặc cả hai;
- **cách chạy:** One agent, hoặc Orchestrator (agent chính chia việc cho các agent vai trò, chạy song song tối đa 3 task).

```sh
cd your-project
trume init
```

Init in một dòng tóm tắt các file sẽ ghi rồi hỏi `Set up trume here?`. Bạn không cần khai báo stack hay lệnh test: agent sẽ hỏi stack trong bước grill và tự điền lệnh test.

**3. Codex: tin tưởng hook một lần.** Mở Codex trong project, chạy `/hooks` và trust các hook của trume. Claude Code không cần bước này.

**4. Nói muốn làm gì.** Mở Claude Code hoặc Codex ở gốc project và prompt, ví dụ:

```text
Làm tính năng tiếp đón bệnh nhân ngoại trú
```

Nếu prompt chưa nói rõ phiên này làm gì, cho ai và cái gì nằm ngoài phạm vi, agent hỏi đúng những chỗ còn thiếu. Research thu thập bằng chứng. Brainstorm so sánh ít nhất hai phương án khả thi, đề xuất một phương án và ghi lại các câu hỏi còn mở. Sau khi kiểm tra tài liệu Brainstorm, agent chuyển sang Grill ngay trong lượt đó để chốt các quyết định với bạn. Brainstorm không cần phê duyệt riêng.

**5. Trả lời Grill và chọn giao diện khi cần.** Design chỉ chạy khi spec đã được duyệt có mục `## Screens`. Agent dùng taste-skill để tạo ba bản HTML A, B, C. Nếu muốn dùng thêm skill UI khác, hãy nêu tên trong prompt. Bạn mở từng bản rồi nhắn lại bản mình chọn.

**6. Duyệt plan.** Xem hành vi sản phẩm, thay đổi kiến trúc, thiết kế chương trình, các task và ca kiểm thử trong cùng một lần duyệt. Dùng hộp thoại Plan mode trên Claude Code hoặc trả lời trong chat trên Codex. Claude Code cũng dùng chat khi Plan mode không khả dụng hoặc bạn từ chối vào chế độ đó.

**7. Nói "merge đi".** Agent ship feature, đợi CI xanh rồi hoàn tất báo cáo đóng feature trong `trume/07-evaluation/`. Báo cáo ghi những gì đã làm, lệnh test và exit code, giả định cần kiểm tra lại, PR và CI. PR vẫn mở cho đến khi bạn nói "merge đi". Sau đó agent merge PR, xóa nhánh và gợi ý feature tiếp theo trong backlog.

Muốn làm tiếp ở phiên mới, chỉ cần nói "tiếp tục" hoặc "what's next?".

---

## Một feature đi qua luồng như thế nào?

| Bước | Ai làm (Orchestrator) | Kết quả |
| --- | --- | --- |
| Research | `researcher` | `trume/01-research/Fxxx-slug.md` ghi bối cảnh, bằng chứng và các phương án ban đầu |
| Brainstorm | `researcher` so sánh, agent chính kiểm tra | `trume/01a-brainstorm/Fxxx-slug.md` ghi ít nhất hai phương án, phương án đề xuất và câu hỏi cho Grill |
| Grill | agent chính hỏi bạn | `trume/02-grill/`: câu hỏi, câu trả lời, bảng Decisions có nguồn (user, doc, code, assumed) |
| Spec | agent viết, `reviewer` duyệt | `trume/03-specs/` ghi vấn đề, ví dụ, REQ-n, user stories, interface contracts, screens, DoD và changelog |
| Design (khi có `## Screens`) | `designer` | `trume/04-design/`: các bản HTML A/B/C, bạn chọn một |
| Plan | `planner` soạn, `reviewer` rà soát, bạn duyệt | `trume/05-plans/` ghi Product Review, Architecture, Program Design, Test Plan và Tasks. Mỗi REQ có ca kiểm thử và dòng Edge trong task phụ trách |
| Test | `tester` | Viết các ca kiểm thử đã duyệt, ghi mã REQ và TC trong tên test. Trume chặn file test mới hoặc đã sửa nếu có mã REQ ngoài spec của feature |
| Code | `implementer` | Code cho test xanh, không được sửa test đã khóa |
| Refactor | `code-simplifier` | Chỉ rút gọn phần code vừa viết, giữ nguyên hành vi. Có thể giữ nguyên code nếu không có gì cần sửa. Trume kiểm tra khóa test và chạy lại toàn bộ suite trước Review |
| Review | `reviewer` | `trume/06-implementation/`: `VERDICT: pass` hoặc `fail` |
| Debug | `debugger` | Tìm nguyên nhân khi Stop fail lần hai hoặc review fail |
| Evaluate | agent | `trume/07-evaluation/` có bảng REQ và các file test tương ứng |

Sau khi xác nhận merge, `docs-manager` rà docs, các bản README và CHANGELOG, rồi báo vị trí và nội dung cần cập nhật. Agent chỉ đọc, không sửa nhánh mặc định. Bước Release rà cả PR được merge ngoài Ship.

Evaluate chỉ xét các file test do task của feature này thêm hoặc sửa rồi khóa. Bảng ghi — nếu REQ chưa có test. Thiếu REQ hoặc TC trong các file test đã khóa, hoặc có mã REQ ngoài spec, đều chặn Evaluate.

Ở chế độ One agent, agent chính tự làm các bước này. Riêng `code-simplifier`, `reviewer`, `docs-manager` và `debugger` vẫn là agent con độc lập. Agent đọc hướng dẫn đầy đủ ở `trume/WORKFLOW.md`.

Brainstorm dùng cùng ID và slug với các bước khác. Bạn có thể tùy chỉnh mẫu qua overlay `feature/brainstorm`. Sau khi nâng cấp, feature đã tới Grill hoặc bước sau có thể tiếp tục với tài liệu hiện có.

---

## Duyệt plan

Spec ghi vấn đề và các ví dụ có kết quả cụ thể. Sau Spec và bước Design nếu có, agent soạn bốn tầng gồm Product Review, Architecture, Program Design và Tasks, kèm Test Plan gắn mỗi ca kiểm thử với REQ và task. Product Review dẫn đến spec và bản giao diện đã chọn hoặc ví dụ trong spec. Architecture ghi phần code có thể dùng lại và giao một task cập nhật `trume/architecture.md` khi đổi component hoặc mô hình dữ liệu.

Trên Claude Code, trume kiểm tra bản thảo trước hộp thoại duyệt và lưu nội dung đã duyệt vào `trume/05-plans/` khi bạn chấp nhận. Khi dùng chat, agent trình bày bản plan hiện tại đã qua kiểm tra. Nếu bạn đồng ý, agent chạy `trume approve plan` trong lượt bạn trả lời. Bạn có thể góp ý và đọc bản sửa trước khi quyết định. Agent bắt đầu triển khai khi bản plan khớp với phiên bản đã duyệt.

Trong TEST, agent đặt tên test theo mẫu `REQ-1 TC-1: trả về mã xác nhận cũ`. Review đối chiếu kết quả mong đợi với giá trị cụ thể trong spec. Khi triển khai, agent chỉ đánh dấu mục checklist đã kiểm chứng và ghi lý do sau `— changed:` hoặc `— skipped:` khi thích hợp. Feature đã mở trước khi nâng cấp tiếp tục theo định dạng plan và luồng cũ.

---

## Tài liệu đầu vào

Bỏ yêu cầu, thiết kế và tài liệu nghiên cứu (md, docx, pdf…) vào `trume/00-inputs/`. Agent đọc một lần ở đầu feature đầu tiên, tóm thành digest trong `trume/00-baseline/inputs/`, rồi lập `backlog.md` và `source-map.md`. Source map nối mỗi heading của tài liệu với một feature trong backlog, hoặc ghi lý do nằm ngoài phạm vi. Sau đó agent chỉ dùng bản digest, và chỉ đọc lại bản gốc khi bạn yêu cầu.

---

## Nhiều repo và monorepo

**Workspace nhiều repo:** clone các repo vào chung một thư mục cha không có `.git`, rồi chạy `trume init` ở thư mục cha. Init tự nhận các repo con, ví dụ `Workspace: 2 repos (api, web).`, và ghi chúng vào `repos:` trong `trume/project.yaml`.

```text
workspace/            # cấp này không có .git
├── api/              # .git/
├── web/              # .git/
└── trume/
```

Init ghi URL `origin` của từng repo vào `remote` và thêm các thư mục repo vào `.gitignore` ở thư mục cha. Để chia sẻ workspace, sau lần init đầu chạy `git init` ở thư mục cha rồi push lên. Thành viên khác clone về và chạy `trume init`: init tự clone các repo còn thiếu từ `remote`. Repo nào clone lỗi thì init báo, làm tiếp phần còn lại và thoát với mã 1; chạy lại `trume init` chỉ thử lại các repo còn thiếu.

Mỗi repo chạy test riêng trong thư mục của nó. Stop bỏ qua test ở lượt chỉ đọc nếu fingerprint của workspace vẫn khớp với đầu phiên. Sau khi có thay đổi, Stop chạy các lệnh test cần thiết và dùng lại kết quả xanh của từng repo nếu fingerprint vẫn khớp. Khi không đọc được fingerprint, Stop chạy lệnh test tương ứng. Evaluate chạy toàn bộ test của workspace. Mỗi feature có nhánh `feat/<feature>` trong từng repo nó sửa, và lúc ship thì mỗi repo một PR.

**Monorepo:** chạy init trong repo như bình thường. Trong bước Grill, agent khai báo các package bằng `trume config test --package <path> "<lệnh>"`. Khi Stop cần chạy test, hook chỉ chạy test của các package đã sửa nếu mọi file thay đổi đều thuộc package có lệnh test. Hook chạy toàn bộ test nếu có thay đổi ở file dùng chung, có package đã sửa thiếu lệnh test, hoặc không xác định được trạng thái đầu phiên.

Để Stop tính fingerprint cho các fixture bị Git bỏ qua, hãy thêm đường dẫn hoặc glob của chúng vào `paths.tests` trong `trume/project.yaml`. Các glob có sẵn dùng để tìm tệp test. Dùng `paths.ignore` để loại tệp đầu ra khớp với glob tự khai báo.

---

## Phê duyệt cutover khi migration

Sau khi Evaluate đạt, agent ship hệ thống đích và ghi lại commit, PR cùng kết quả CI. Theo mặc định, agent trình bày bằng chứng đối chiếu và cách rollback cho phiên bản đã ship rồi chờ bạn phê duyệt cutover. Nếu đặt `approvals.migrationCutover: false` trong `trume/project.yaml`, trume có thể đóng feature sau khi ship nếu không có đơn vị nào viện dẫn sai khác với hệ thống cũ. Nếu có sai khác được viện dẫn, bạn vẫn phải phê duyệt cutover.

---

## Kiểu cài

| Kiểu cài | Project nhận được | Thành viên khác cần làm |
| --- | --- | --- |
| **link** (mặc định) | Hook gọi lệnh `trume` global; bản sao skill được Git bỏ qua | Cài trume global, rồi chạy `trume init` trong bản clone |
| **vendor** | Hook, skill và runtime đóng gói trong `trume/vendor/` | Chỉ cần Node.js 22 trở lên |

Với `vendor`, commit cả `trume/vendor/` cùng file của từng CLI đã chọn: `.claude/` và `CLAUDE.md` cho Claude Code; `.codex/`, `.agents/` và `AGENTS.md` cho Codex.

### Nâng cấp project

```sh
trume upgrade --dry-run
trume upgrade
trume upgrade --cli both
```

Upgrade làm mới hướng dẫn, hook, skill và agent theo phiên bản trume đang cài. Nó chỉ thay file của trume, không đụng file bạn tự viết. Sau đó nó in các mục trong `CHANGELOG.md` của những phiên bản project đã bỏ qua.

---

## Lệnh

Bạn có thể yêu cầu agent mở feature, sửa lỗi, báo tiến độ, tiếp tục hoặc tạm dừng bằng lời bình thường. Agent tự chạy các lệnh workflow. Nếu hook không lấy được trạng thái đầu phiên, nó nhắc agent chạy `trume status`.

| Lệnh terminal | Công dụng |
| --- | --- |
| `trume init` | Thiết lập project hoặc khôi phục file còn thiếu trong bản clone |
| `trume upgrade` | Cập nhật project lên phiên bản trume đang cài |
| `trume doctor` | Kiểm tra cài đặt khi hook hoặc agent gặp lỗi |

### Overlay của project

Commit các overlay đã duyệt trong `trume/overlays/` để chia sẻ với nhóm. Worktree của task dùng overlay từ checkout cha. Xem lịch sử bằng `git log -p trume/overlays/<file>` và khôi phục bản cũ bằng `git checkout <rev> -- trume/overlays/<file>`. `trume overlay rollback` đưa các lần sử dụng sau về bản đi kèm trume. Tài liệu đã tạo giữ nguyên nội dung.

Khi đọc hoặc ghi overlay cũ lần đầu, trume chuyển tệp từ `.trume/overlays/` sang `trume/overlays/`. `trume upgrade` chuyển các overlay còn lại. Nếu có cả hai bản, trume dùng bản trong repo và `trume doctor` chỉ đường dẫn của tệp cũ cần xóa. Bản nháp, đề xuất đang chờ duyệt, khóa, tín hiệu và bài học skill mới nằm trong `.trume/`.

---

## Bảo vệ

Hook bảo vệ dữ liệu trạng thái, tệp quy trình của trume và các test đã khóa trước những thay đổi mà hook nhận diện được. Claude Code và Codex quản lý cấu hình riêng và quyền truy cập hệ thống tệp. Lệnh nới gate chỉ chạy được trong lượt bạn vừa nhắn, và được ghi audit kèm câu prompt của bạn. Đặt model cho từng vai trò trong tệp agent của CLI tương ứng dưới `.claude/agents/` hoặc `.codex/agents/`. Init và upgrade tạo tệp trume còn thiếu và giữ các tệp hiện có.

Agent chỉ được merge pull request khi bạn yêu cầu trong lượt hiện tại. Trume bỏ qua cấu hình `gates.guard` cũ trong các dự án đã thiết lập.

---

## Phát triển

Điểm vào CLI là `src/cli.ts`. Xử lý lệnh nằm trong `src/cli/`, còn các hook và bộ Guard nằm trong `src/hooks/`. Cài đặt dự án và agent nằm trong `src/install/`. Các phần xử lý feature, task, kiểm thử và worktree nằm trong `src/core/`.

Mọi bước kiểm tra tự động chạy trên runner do GitHub Actions cung cấp. Push nhánh làm việc và đợi tất cả kiểm tra của đúng commit SHA vừa push thành công. Nhánh phát triển dùng `ci.yml` và mặc định chạy trên Ubuntu. Nhánh `main` dùng `release.yml` để chạy cùng các bước kiểm tra trước khi đóng gói plugin vào nhánh `release`.

```sh
git push -u origin HEAD
gh run list --commit "$(git rev-parse HEAD)" --workflow ci.yml
gh run watch <run-id> --exit-status
```

Workflow chạy typecheck, lint, toàn bộ test Bun và build plugin, sau đó dùng Node.js 22 để smoke test bundle. Để kiểm tra thêm trên Windows, mở **Actions → CI → Run workflow**, chọn nhánh cần kiểm tra và `windows-latest`, rồi xác nhận lượt chạy dùng đúng commit SHA.

---

## Ghi nhận

Các vòng hỏi của Grill, glossary và ADR của dự án, cùng các skill `codebase-design`, `writing-for-agents`, `to-questionnaire`, `brainstorm`, `plan`, `tdd` và `debug` đi kèm được chuyển thể từ các skill của Matt Pocock theo giấy phép MIT. [mattpocock/skills](https://github.com/mattpocock/skills) · [NOTICE](./NOTICE)

Các nguyên tắc viết code trong hướng dẫn agent (suy nghĩ trước khi code, giữ đơn giản, sửa đúng chỗ, đặt mục tiêu kiểm chứng được) theo quan sát của **[Andrej Karpathy](https://x.com/karpathy)** về những lỗi LLM hay mắc khi viết code, được trume diễn đạt lại bằng lời của mình.

## Giấy phép

Apache-2.0. Xem [LICENSE](./LICENSE) và [NOTICE](./NOTICE).
