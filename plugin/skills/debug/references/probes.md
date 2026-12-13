# Gather evidence for a cause

Use the reduced reproduction to rank explanations. For each, predict one difference you could observe between a failing case and a good one. For example, if a replayed request reuses an expired record, the record's expiry at the read boundary should precede the replay time. Compare the two paths at that boundary and follow the evidence to the code that chose the record.

Start with debugger or REPL inspection, existing logs or a diff against the working revision. If you need instrumentation, give each probe one prediction and collect only the fields that can confirm or falsify it. Give temporary log lines one unique prefix, such as `[DEBUG-a4f2]`. Leave out credentials and personal data. A read-only debugger gives any proposed writes to the main agent or implementer.

For a slowdown, use a timing harness, profiler or query plan and compare against the baseline. At cleanup, search for the temporary prefix and remove the probes before rerunning the original check.
