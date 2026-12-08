---
name: fix-a-bug
description: The steps for fixing a reported bug — reproduce, find the cause, fix, prove it.
---
# Fixing a bug

1. Reproduce it first. Write the smallest command or test that shows the failure, and run it. If you cannot reproduce it, stop and say what you tried.
2. Find the cause, not the symptom: read the code path end to end with `grep` and `read`.
3. Write a failing test that captures the bug, if the project has tests.
4. Make the fix. Keep it small.
5. Run the new test and the full suite. Both must pass.
6. Report: the cause in one sentence, the fix, the test, and the suite result.
