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

> Harness spec + TDD cho Claude Code và Codex, có hook giữ đúng luồng. Bạn chỉ cần prompt, AI làm hết.

trume đưa một ý tưởng, bộ tài liệu hoặc code có sẵn qua một luồng có kiểm tra:

```text
research → grill → spec → design → plan → implement → evaluate → close
                                          test → code → simplify → review
```

Mọi tài liệu của từng bước nằm trong `trume/`. Hook của trume chạy test thật mỗi khi agent dừng, khóa test sau khi viết, và chặn những thay đổi đi tắt.

---

## Vì sao dùng trume?

- **Bạn chỉ cần prompt.** Bạn nói muốn làm gì, trả lời các câu grill khó, chọn giao diện, rồi nói "merge đi". Agent tự chạy mọi lệnh trume, tự viết spec, plan, test, code và tự duyệt bằng một reviewer độc lập.
- **Test là luật.** Agent viết test đỏ trước, trume khóa test lại, rồi mới cho code. Khi agent dừng, test thật được chạy; test đỏ thì agent phải sửa tiếp.
- **Review độc lập.** Spec, baseline và code đều qua một reviewer chỉ đọc. Review fail 2 lần thì task bị khóa và báo cho bạn.
- **Ít tốn token.** Tài liệu đầu vào được đọc một lần rồi tóm thành bản digest. Sau 150k token, agent chỉ chuyển phiên khi đã xong task hoặc xong bước, không bao giờ ngắt giữa chừng.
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

Nếu prompt chưa nói rõ phiên này làm gì, cho ai và cái gì nằm ngoài phạm vi, agent hỏi đúng những chỗ còn thiếu. Sau đó agent research rồi grill bạn ngay trong lượt đó.

**5. Trả lời grill và chọn giao diện.** Đây là hai chỗ duy nhất agent dừng lại chờ bạn. Với tính năng có màn hình, agent làm các bản HTML A, B, C. Bạn mở từng bản rồi nhắn lại bản mình chọn.

**6. Nói "merge đi".** Khi feature đóng, agent viết báo cáo vào `trume/07-evaluation/`, gồm những gì đã làm, lệnh test và exit code, giả định cần kiểm tra lại, PR và CI. Bạn nói "merge đi" thì agent merge PR, xóa nhánh và gợi ý feature tiếp theo trong backlog.

Muốn làm tiếp ở phiên mới, chỉ cần nói "tiếp tục" hoặc "what's next?".

---

## Một feature đi qua luồng như thế nào?

| Bước | Ai làm (Orchestrator) | Kết quả |
| --- | --- | --- |
| Research | `researcher` | `trume/01-research/Fxxx-slug.md`: bối cảnh, phát hiện, phương án, câu hỏi cho grill |
| Grill | agent chính hỏi bạn | `trume/02-grill/`: câu hỏi, câu trả lời, bảng Decisions có nguồn (user, doc, code, assumed) |
| Spec | agent viết, `reviewer` duyệt | `trume/03-specs/`: REQ-n, user stories, interface contracts, screens, DoD, changelog |
| Design | `designer` | `trume/04-design/`: các bản HTML A/B/C, bạn chọn một |
| Plan | `planner` | `trume/05-plans/`: task nhỏ, mỗi task có REQ, file, phụ thuộc và cách kiểm tra |
| Test | `tester` | Test đỏ nêu rõ REQ, sau đó trume khóa test |
| Code | `implementer` | Code cho test xanh, không được sửa test đã khóa |
| Simplify | `simplifier` | Dọn code vừa viết; nếu test đỏ thì khôi phục bản xanh |
| Review | `reviewer` | `trume/06-implementation/`: `VERDICT: pass` hoặc `fail` |
| Debug | `debugger` | Tìm nguyên nhân khi Stop fail lần hai hoặc review fail |
| Evaluate | agent | `trume/07-evaluation/`: báo cáo đóng feature |

Ở chế độ One agent, agent chính tự làm các bước này. Riêng `reviewer` và `debugger` vẫn là agent con độc lập. Agent đọc hướng dẫn đầy đủ ở `trume/WORKFLOW.md`.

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

Mỗi repo chạy test riêng trong thư mục của nó. Khi Stop, chỉ chạy test của repo vừa đổi. Mỗi feature có nhánh `feat/<feature>` trong từng repo nó sửa, và lúc ship thì mỗi repo một PR.

**Monorepo:** chạy init trong repo như bình thường. Trong bước grill, agent khai báo các package bằng `trume config test --package <path> "<lệnh>"`. Khi Stop, nếu chỉ sửa trong một package thì chỉ chạy test của package đó; sửa file dùng chung thì chạy toàn bộ test.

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

Bạn chỉ cần `init` và `upgrade`. Các lệnh còn lại do agent tự chạy trong lúc làm.

| Lệnh | Công dụng |
| --- | --- |
| `trume init` | Thiết lập project, hoặc khôi phục file còn thiếu trong bản clone |
| `trume upgrade [--dry-run] [--cli …] [--install …]` | Cập nhật project lên phiên bản trume đang cài |
| `trume status` / `trume doctor` | Xem bước hiện tại / kiểm tra cài đặt |
| `trume feature <tên>` / `trume fix <mô tả>` | Mở feature hoặc bản sửa lỗi |
| `trume next` | Sang bước tiếp theo khi bước hiện tại đã xong |
| `trume approve <id> <spec\|design\|…>` | Ghi approval: spec do agent duyệt sau reviewer; design và cutover chỉ trong lượt bạn vừa nhắn |
| `trume config test [--repo <tên>\|--package <path>] "<lệnh>"` | Đặt lệnh test |
| `trume override …` | Tạm nới một gate, chỉ khi bạn yêu cầu |

---

## Bảo vệ

Hook bảo vệ state của trume, file cấu hình hook, test đã khóa và các file hệ thống trong `trume/`. Lệnh nới gate chỉ chạy được trong lượt bạn vừa nhắn, và được ghi audit kèm câu prompt của bạn. Guard là lưới an toàn: sandbox và quyền của CLI vẫn quan trọng.

---

## Phát triển

```sh
bun install
bunx tsc --noEmit
bunx biome check src test
bun test
bun run build
```

Push nhánh làm việc để CI chạy typecheck, lint, test và build trên Ubuntu. Push vào `main` thì workflow Release đóng gói plugin vào nhánh `release`.

---

## Ghi nhận

Kỷ luật quy trình của trume chịu ảnh hưởng lớn từ **[Superpowers](https://github.com/obra/superpowers)** của Jesse Vincent: lập kế hoạch trước khi code, phát triển hướng test, debug có hệ thống, và chỉ cho code sau khi thiết kế đã được duyệt. Một phần các skill `plan`, `tdd` và `debug` đi kèm trume được chuyển thể từ Superpowers theo giấy phép MIT; thông báo giấy phép nằm trong [NOTICE](./NOTICE). Xin cảm ơn.

Các vòng hỏi của Grill, glossary và ADR của dự án, cùng các skill `codebase-design`, `writing-for-agents` và `to-questionnaire` đi kèm được chuyển thể từ **[mattpocock/skills](https://github.com/mattpocock/skills)** của Matt Pocock theo giấy phép MIT; thông báo giấy phép nằm trong [NOTICE](./NOTICE).

Các nguyên tắc viết code trong hướng dẫn agent (suy nghĩ trước khi code, giữ đơn giản, sửa đúng chỗ, đặt mục tiêu kiểm chứng được) theo quan sát của **[Andrej Karpathy](https://x.com/karpathy)** về những lỗi LLM hay mắc khi viết code, được trume diễn đạt lại bằng lời của mình.

## Giấy phép

Apache-2.0. Xem [LICENSE](./LICENSE) và [NOTICE](./NOTICE).
