---
readme: plugins/ask-sorter-local/README.md
---

Local ask sorter: a small model on this machine finds which of your asks wait for an answer, so the Questions list shows those and leaves out requests for work. It is a second opinion on the built-in word lists and overrules them only where it is sure. Off by default: it needs a model folder and onnxruntime-node; `notre plugins enable ask-sorter-local` turns it on.

## Use cases

1. **Questions with no question mark**: "tell me which one is faster" shows in your Questions list; "could it also sort by date?" is work, and does not.
2. **Asks that never leave the machine**: a model in this process reads them, not a provider.
3. **No cost per ask**: each ask is read once, in a fraction of a second of processor time.
