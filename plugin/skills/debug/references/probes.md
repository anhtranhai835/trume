# Gather evidence for a cause

Use the reduced reproduction to rank explanations. For each, predict one difference you could observe between a failing case and a good one. For example, if a replayed request reuses an expired record, the record's expiry at the read boundary should precede the replay time. Compare the two paths at that boundary and follow the evidence to the code that chose the record.

Start with existing logs, a diff against the working revision, or debugger inspection. If you need instrumentation, give each probe one question and collect only the fields that answer it. Leave out credentials and personal data. A read-only debugger gives any proposed writes to the main agent or implementer. Remove temporary probes before the final check.
