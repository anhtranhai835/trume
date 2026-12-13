# Substitutes at system boundaries

Keep the modules that implement the behavior in the test. Substitute an external dependency when its live behavior would be slow, unsafe or hard to control. Prefer an isolated test database or temporary directory when real persistence is part of the result. Use a controlled clock or random source when the expected output depends on it.

Pass the external operation through the existing adapter or a narrow dependency. For example, a receipt test can supply an email adapter that returns a known failure and then check whether the receipt remains pending through the receipt API. Use a separate, simple fixture for a successful response. Check the outbound call itself only when the call is a promised result, such as sending exactly one confirmation.

Give a test double the operation it needs, such as `sendReceipt(order)` at the mail seam. A generic request double that branches on URLs or payloads duplicates the adapter and can hide a mismatch. When a failure is hard to reach, first look for a controllable system boundary such as the file system, a child process or the network.
