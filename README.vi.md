```
████████╗██████╗ ██╗   ██╗███╗   ███╗███████╗    ╭────╮
╚══██╔══╝██╔══██╗██║   ██║████╗ ████║██╔════╝   ╱      ╲
   ██║   ██████╔╝██║   ██║██╔████╔██║█████╗     │      │
   ██║   ██╔══██╗██║   ██║██║╚██╔╝██║██╔══╝     ╲      ╱
   ██║   ██║  ██║╚██████╔╝██║ ╚═╝ ██║███████╗    ╰────╯╲
   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚══════╝           ╲╲
hook-enforced spec + TDD for coding agents
```

# trume

[![npm](https://img.shields.io/npm/v/%40anhtranhai835%2Ftrume)](https://www.npmjs.com/package/@anhtranhai835/trume)

[English](https://github.com/anhtranhai835/trume/blob/main/README.md) · **Tiếng Việt**

> Harness spec + TDD cho coding agent, có hook giữ đúng luồng. Bạn chốt yêu cầu và duyệt plan. Agent triển khai theo plan.

```text
research → brainstorm → grill → spec → [design] → plan → duyệt → implement → evaluate → close
                                                                 test → code → refactor → review
```

trume chạy với **Claude Code**, **Codex**, **Cursor** và **Antigravity CLI** (`agy`). Hook của trume bảo vệ file workflow và test đã khóa, còn hook Stop chạy test trước khi agent dừng. Hỏi quyền, sandbox và model vẫn do host quản lý.

## Bắt đầu nhanh

Cần Node.js 22+ và Git.

```bash
npm install -g @anhtranhai835/trume
cd your-project
trume init                 # hoặc: trume init --yes --cli claude,cursor
```

Mở host ở thư mục gốc project và nói muốn làm gì, ví dụ “Bắt đầu feature: tiếp đón ngoại trú.” Trong Codex, chạy `/hooks` một lần và tin cậy các hook của trume.

## Tài liệu

Tài liệu chi tiết viết bằng tiếng Anh:

| Tài liệu | Nội dung |
| --- | --- |
| [Getting started](https://github.com/anhtranhai835/trume/blob/main/docs/getting-started.md) | Cài đặt, `trume init`, kiểu cài, nâng cấp, plugin marketplace |
| [Hosts](https://github.com/anhtranhai835/trume/blob/main/docs/hosts.md) | File của từng host, host nào thực thi gì, ghi chú cho Cursor và agy |
| [Workflow](https://github.com/anhtranhai835/trume/blob/main/docs/workflow.md) | Nhiều repo, inherit, migration, chọn UI, duyệt plan, kiểm tra khi Stop, overlay, khóa test, task song song |
| [Development](https://github.com/anhtranhai835/trume/blob/main/docs/development.md) | Cấu trúc code, CI, phát hành lên npm và GitHub Packages |
| [Changelog](https://github.com/anhtranhai835/trume/blob/main/CHANGELOG.md) | Thay đổi theo từng phiên bản |

## Tài liệu bên thứ ba

trume đóng gói các skill chuyển thể từ **[mattpocock/skills](https://github.com/mattpocock/skills) 1.3.2**, Copyright (c) 2026 Matt Pocock, dùng theo **Giấy phép MIT**. Các skill chuyển thể gồm `brainstorm`, `codebase-design`, `debug`, `domain-modeling`, `grill`, `plan`, `prototype`, `research`, `review`, `ship`, `spec`, `tdd`, `to-questionnaire`, `wizard` và `writing-for-agents`. Toàn văn giấy phép MIT nằm trong [NOTICE](https://github.com/anhtranhai835/trume/blob/main/NOTICE).

Các nguyên tắc viết code trong hướng dẫn agent của trume dựa trên nhận xét của [Andrej Karpathy](https://x.com/karpathy) về các lỗi thường gặp khi LLM viết code, được viết lại bằng lời của trume.

## Giấy phép

trume dùng giấy phép Apache-2.0. Xem [LICENSE](https://github.com/anhtranhai835/trume/blob/main/LICENSE) và [NOTICE](https://github.com/anhtranhai835/trume/blob/main/NOTICE). Giấy phép MIT ở trên áp dụng cho phần chuyển thể từ mattpocock/skills.
