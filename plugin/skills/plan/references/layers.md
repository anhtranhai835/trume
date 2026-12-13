# Four layers and Test Plan

Use the approved spec and chosen design as the inputs. Start with Existing Code so the rest of the plan reflects the code and side effects already in the project.

## Product Review

Use three to six lines to state the problem, desired behavior and user-facing example. Link to the approved spec and selected mock-up, or to the spec's Examples for a feature without screens.

## Architecture

Read `trume/architecture.md` and describe the changes it needs.

- **Existing Code** inventories every table the feature writes and each side effect, including mail, files, external APIs, audit logs and ID generation. Cite the existing writer or caller as `path:line`. Record `reuse`, `extend`, `supersede` or `duplicate` in Verdict and explain the decision in Note. If the search finds no writer or caller, record `none found: <search command>`. Include at least one row.
- **Components** records new or changed responsibilities and why any new external dependency is needed.
- **Contracts** states which components interact and gives the call or event, inputs, outputs and failure behavior.
- **Data Model** records changed entities, fields and relationships.
- **Constraints** covers performance, security, compatibility and other applicable limits.

Include `trume/architecture.md` in a task's Files whenever Components or Data Model changes.

## Program Design

Put changed **Types** and public **Signatures** in fenced code blocks. Write a **Call Graph** edge as `caller → callee`, one per line. A feature with at most three tasks, no new dependency and no schema migration may use `None.` for inapplicable Architecture and Program Design subsections. The reviewer checks those conditions. Include the Existing Code table even for a small feature.

## Test Plan

Give each case a unique `TC-n`, its spec REQ, its public seam, the given state and input, the literal expected result from the spec, and the owning task. Cover each REQ. Include meaningful edge and UI states and use the fewest cases that cover the required behavior.

## Tasks

Split work by observable behavior. Include the relevant TC IDs and signatures so an implementer can take a task with its spec requirements, test rows and interfaces. See `task-format.md`.

## Example

````markdown
## Product Review

- Problem: A pickup retry can lose the original confirmation.
- Desired behavior: Return the original confirmation for the same request ID.
- Example: [Pickup specification](../03-specs/F001-pickup.md#examples).

## Architecture

### Existing Code

| Table / side effect | Existing writer or caller (file:line) | Verdict | Note |
| --- | --- | --- | --- |
| Pickup store | src/pickup.ts:24 | extend | Look up the request ID before inserting. |

### Components

Extend the pickup registration handler.

### Contracts

The pickup API calls registerPickup with the request ID and receives the confirmation and HTTP status. Invalid requests use the API's existing validation response.

### Data Model

Store the request ID on each pickup record.

### Constraints

A retry with the same request ID returns the stored confirmation.

## Program Design

### Types

```ts
type PickupRequest = { requestId: string };
type PickupResponse = { status: 200 | 201; confirmation: string };
```

### Signatures

```ts
declare function registerPickup(input: PickupRequest): PickupResponse;
```

### Call Graph

POST /pickups → registerPickup
registerPickup → pickup store

## Test Plan

| TC | REQ | Seam | Given / Input | Expected (literal from REQ) | Task |
| --- | --- | --- | --- | --- | --- |
| TC-1 | REQ-1 | POST /pickups | First request r-01 | 201 {"confirmation":"P-001"} | T01 |
| TC-2 | REQ-1 | POST /pickups | Retry r-01 | 200 {"confirmation":"P-001"} | T01 |

## Tasks

### T01 Register a pickup with a confirmation number
- REQ: REQ-1
- Files: src/pickup.ts, test/pickup.test.ts, trume/architecture.md
- Depends:
- Tests: TC-1, TC-2
- Path: POST /pickups → registerPickup → pickup store → HTTP response
- Interfaces: registerPickup(input: PickupRequest): PickupResponse
- [ ] Tests: TC-1 and TC-2 in test/pickup.test.ts pass through POST /pickups.
- [ ] Reuse: Use the Existing Code pickup writer for first submissions and retries.
- [ ] Contract: Verify status 201 on creation and 200 on retry.
- [ ] Edge REQ-1 [Timing] retry request r-01 => 200 {"confirmation":"P-001"}
- [ ] Update the pickup component and request ID in trume/architecture.md.
````
