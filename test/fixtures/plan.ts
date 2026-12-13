export const layeredLoginPlan = `## Product Review

First-time users need a session. See [Login spec](../03-specs/F001-login.md).

## Architecture

### Existing Code

| Table / side effect | Existing writer or caller (file:line) | Verdict | Note |
| --- | --- | --- | --- |
| Session | src/login.ts:12 | extend | Keep the same writer. |

### Components

Login creates the first session.

### Contracts

Login returns the new session to the caller.

### Data Model

None.

### Constraints

None.

## Program Design

### Types

~~~ts
type Login = { id: string };
~~~

### Signatures

~~~ts
function login(id: string): Login;
~~~

### Call Graph

login → createSession

## Test Plan

| TC | REQ | Seam | Given / Input | Expected | Task |
| --- | --- | --- | --- | --- | --- |
| TC-1 | REQ-1 | Login | first login | create session | T01 |

## Tasks

### T01 Session

- REQ: REQ-1
- Files: src/login.ts, test/login.test.ts, trume/architecture.md
- Depends:
- Tests: TC-1
- Path: login → create session
- Interfaces: login(id: string): Login
- [ ] Tests: TC-1 in test/login.test.ts
- [ ] Reuse: extend the session writer
- [ ] Contract: return the created session
- [ ] Edge REQ-1 [State] first login => create session
`;
