# @notrecode/ask-sorter-local

Local ask sorter: a small model run on this machine is a second opinion on which of your asks wait for an answer. The word lists of [`workstream`](../workstream/README.md) decide, and the model overrules them where it is sure (`workstream.asks.sort`). So the Questions list also shows a question with no question mark ("tell me which one is faster") and leaves out a request worded as a question ("could it also sort by date?").

A built-in, **off by default**: it needs a model folder and `onnxruntime-node`, which notrecode does not install.

## Setup

1. Put the ask sorter model in a folder: `model.onnx`, `pieces.json` and `config.json`, as its export writes them. The model is not offered for download yet, and nothing is downloaded.
2. Install `onnxruntime-node` where the server can import it.
3. `notre config set plugins.builtin.ask-sorter-local.config.folder <folder>`, or Settings › Plugins › Local ask sorter › Folder.
4. `notre plugins enable ask-sorter-local`. Undo: `notre plugins disable ask-sorter-local`, and the word lists sort alone again.

## Settings

| Setting       | Default | Notes                                                                                                    |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `folder`      | none    | The folder that holds the model. Without it the word lists sort alone.                                   |
| `keepMinutes` | 5       | Minutes the model stays in memory after it read an ask (0–1440). The next new ask after that reloads it. |
| `threads`     | 2       | Processor threads the model may use for one ask (1–16).                                                  |

## Against the word lists

All of these asks are invented, and none was used for training. The first two sets were kept apart until the model was done; the third was read while it was being improved.

| Invented asks            | Rightly listed or left out, word lists | Same, with the model | Questions found, word lists | Same, with the model | Wrongly listed, word lists | Same, with the model |
| ------------------------ | -------------------------------------- | -------------------- | --------------------------- | -------------------- | -------------------------- | -------------------- |
| 100, kept apart          | 79                                     | 94                   | 24 of 40                    | 37                   | 5                          | 3                    |
| 143, kept apart          | 107                                    | 136                  | 36 of 57                    | 57                   | 15                         | 7                    |
| 50, read while improving | 43                                     | 43                   | 16 of 20                    | 18                   | 3                          | 5                    |

The model file is 92 MB. On an Apple M1 Pro that was also doing other work, with two threads, an ask takes about 8 ms (median of 300 invented ones), one of 290 tokens 0.14 s, and loading the model 0.7 to 0.9 s. A Node process that runs only the model peaks at about 0.31 GB.

## How an ask is read

1. The word lists give each ask a kind.
2. The model reads the ask alone, never the message around it. An ask longer than 192 tokens keeps its first 48 and its last 144.
3. One pass says how sure the model is that the ask is a question. An ask the words call a question is left out when that share is under `dropBelow`, and one they call something else is listed from `addFrom` on. Between the two the words stand. Both cut-offs are measured for each export and sit in its `config.json`.
4. The Questions list never waits for the model. An ask it has not read yet is sorted by the word lists, is read in the background, and an open list refreshes when the answer differs. Each ask is read once while the server runs.

The tokenizer is a TypeScript port, checked against the original on 600 invented texts: the same tokens for each.

## Failures

With no folder, no runtime or a file that does not load, the word lists go on sorting. Health names the fix and tells the inbox once a day at most, and the load is tried again after five minutes, so installing the runtime needs no restart. The entry closes when the model loads.

## Known gaps

- Catching the asks in a message keeps the word lists. The model calls a go-ahead such as "yes, do the second one" an agreement, and a go-ahead has to be caught as work.
- The invented asks are short (13 to 51 tokens). How well it sorts a long ask is not measured.
- The unit tests run a fake session; the real `onnxruntime-node` run is periodic check TTM2 in plans/17.
