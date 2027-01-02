# @notrecode/ask-sorter-local

Local ask sorter: a small model run on this machine says what each of your asks wants: an answer (a question), work (a request) or nothing (an agreement). It takes the place of the word lists of [`workstream`](../workstream/README.md) for `workstream.asks.sort`, so the Questions list shows the asks that wait for an answer and leaves out requests worded as questions ("could it also sort by date?").

A built-in, **off by default**: it needs a model folder and `onnxruntime-node`, which notrecode does not install.

## Setup

1. Put the ask sorter model in a folder: `model.onnx`, `pieces.json` and `config.json`, as its export writes them. The model is not offered for download yet, and nothing is downloaded.
2. Install `onnxruntime-node` where the server can import it.
3. `notre config set plugins.builtin.ask-sorter-local.config.folder <folder>`, or Settings › Plugins › Local ask sorter › Folder.
4. `notre plugins enable ask-sorter-local`. Undo: `notre plugins disable ask-sorter-local`, and the word lists sort again.

## Settings

| Setting       | Default | Notes                                                                                                    |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `folder`      | none    | The folder that holds the model. Without it the word lists sort your asks.                               |
| `keepMinutes` | 5       | Minutes the model stays in memory after it read an ask (0–1440). The next new ask after that reloads it. |
| `threads`     | 2       | Processor threads the model may use for one ask (1–16).                                                  |

## Against the word lists

All of these asks are invented, and none was used for training. The first two sets were kept apart until the model was done; the third was read while it was being improved.

| Invented asks            | Right kind, word lists | Right kind, model | In the Questions list or not, word lists | Same, model |
| ------------------------ | ---------------------- | ----------------- | ---------------------------------------- | ----------- |
| 100, kept apart          | 62                     | 93                | 79                                       | 94          |
| 143, kept apart          | 76                     | 138               | 107                                      | 140         |
| 50, read while improving | 41                     | 46                | 43                                       | 46          |

The model file is 92 MB. On an Apple M1 Pro that was also doing other work, with two threads, an ask takes about 8 ms (median of 300 invented ones), one of 290 tokens 0.14 s, and loading the model 0.7 to 0.9 s. A Node process that runs only the model peaks at about 0.31 GB.

## How an ask is read

1. The model reads the end of what the message said before the ask (96 tokens at most), then the ask. An ask longer than 192 tokens keeps its first 48 and its last 144.
2. One pass gives three scores; the highest is the kind.
3. The Questions list never waits for the model. An ask it has not read yet is sorted by the word lists, is read in the background, and an open list refreshes when the answer differs. Each ask is read once while the server runs.

The tokenizer is a TypeScript port, checked against the original on 600 invented texts: the same tokens for each.

## Failures

With no folder, no runtime or a file that does not load, the word lists go on sorting. Health names the fix and tells the inbox once a day at most, and the load is tried again after five minutes, so installing the runtime needs no restart. The entry closes when the model loads.

## Known gaps

- Catching the asks in a message keeps the word lists. The model calls a go-ahead such as "yes, do the second one" an agreement, and a go-ahead has to be caught as work.
- The invented asks are short (13 to 51 tokens). How well it sorts a long ask is not measured.
- The unit tests run a fake session; the real `onnxruntime-node` run is periodic check TTM2 in plans/17.
