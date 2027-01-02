---
name: train-small-model
description: Train, judge and ship a small model of our own for one narrow local job (thread titles, a classifier for turn endings or asks) — a measurable goal first, a blind judge on messages kept out of training, a pretrained start, teacher labels filtered by confidence, a model that learns to rank its own drafts, a guarded run on a shared graphics card, a 4-bit export to the runtime the product uses, and what failed. Use before proposing, training, judging or shipping any small trained model, or when someone asks whether a small model could do a job.
---

# Train a small model

What the thread-title work taught, in the order the work happens. It cost several nights of graphics-card time and
many judge rounds; most of it is about not fooling yourself. The record of that work is SM1–SM10 in
[plans/15-inspiration.md](../../../../plans/15-inspiration.md#small-trained-models-2026-12-26).

## 1. Goal, baseline and the one number

1. Write the goal as numbers before any training: a score on a fixed test set, a bad-result share, a size and a time
   per answer on named hardware. A feature that spends machine time on its own ships off by default.
2. The test set is **invented** text, written for the job, never trained on, and split off before the first run.
   Real messages stay on the owner's own machines and only the models the owner named read them. Ask the owner
   before training on them, and ask again before publishing weights that learned from them.
3. Always score a reference next to the model in the **same** judge run (today's answer, or what an agent writes).
   Judges use different scales: one judge put the same models a whole point higher than another. Compare the
   **share** (model score ÷ reference score), never a raw score against a goal set under another judge.
4. Repeat the judge run at least twice before calling a gain: the share moved by about ±0.01 between identical runs.
5. A test set is used up once you read its rows to learn why the model fails. Call it a development set from then on
   and have another writer make a fresh one. Check the old set's labels against your own rule while you are there: a few
   of ours were wrong.
6. Every score written in the repository says it was measured on invented texts.

## 2. Judge

1. Blind: the judge sees shuffled candidates without model names, in batches, with one fixed rubric and a "bad" line
   (3 of 10 or less). Keep every round's marks in `.tmp/<topic>/<date>/`.
2. Word-overlap measures (shared words with the reference) misled: they ranked a model up that every judge put last.
   Use them for checkpoints at most, never for a decision.
3. Free judges only see invented rows, with a zero price cap; a paid judge needs the owner's or orchestrator's go.
4. Once a judge's marks were used for training, that judge is partial. Confirm a gain with a second judge that marked
   none of the training rows, and ship only when both agree.
5. Ask for the marks in calls of about 20 messages with up to 8 candidates each: cheaper than one message a call,
   and the candidates of one message are compared side by side.

## 3. Train

1. **Start from a model that already knows language** (Apache-2.0 or MIT, licence read). Models trained from scratch
   at a few million weights lost to everything, in every version.
2. **Size beats more of the same data.** Doubling rows of the same kind gained nothing measurable; the next model size
   up gained clearly. Ask the owner for the size and time budget first, then take the largest model inside it.
3. **Distil from a bigger model, keeping only what it is surest of.** Fine-tune a bigger teacher, let it label the
   training messages, score each label by its mean token log-probability, and train the small model on the teacher's
   label for the surest half and on the reference label elsewhere.
4. **Cheap checks over the beams are free points.** Generate a few beams and take the first that passes plain rules
   (same language as the input, no unknown-piece mark `⁇`, no repeated word, fits the length). It never hurt and
   fixed most broken-letter and wrong-language answers.
5. **Sort the remaining bad answers by failure mode before adding data.** What was left were meaning errors (naming a
   detail instead of the ask, naming the wrong task), mostly on structured briefs. More rows of the same kind do not fix
   those; rows written for each failure mode, in contrasting pairs, do (section 3b did it for a classifier).
6. **Teach the model to rank its own drafts.** Let it write about five drafts per message (the best beams and a few drawn
   ones), have the judge mark them blind, and train with a margin between every two drafts that differ by a whole mark,
   next to the usual loss on the best one (the BRIO method). First measure the room: the mean mark of the best draft
   against the mean mark of the first. Keep some hundred messages out and save the step that picks best on them.
7. **Train with the rounding the product will use.** When the product runs 4-bit weights, compute with weights
   rounded to 4 bits during the last training and let the gradient pass through. The small model lost quality when it was
   rounded afterwards and lost none this way.
8. Changing one part at a time (only the decoder, or only the encoder) needs much less card memory and tells you which part
   gained. Parts that stay fixed can be rounded once, before the run.

## 3b. A classifier instead of a writer

1. Start from a small pretrained encoder that knows the languages you need, and put one linear layer on the first token
   and the mean of the others. Training takes minutes; the work is in the rows.
2. Write the labelling rule down first, with the hard cases ("could it also…" is a request, not a question). Have one model
   write rows per missed kind and another label them blind; drop the rows they disagree on.
3. Train at least three seeds: ours differed by up to 5 right answers in 100. Choose the seed on one set and report
   it on another.
4. Run one text at a time with no padding, in training checks and in the product: padding alone moved a probability by
   almost a half.
5. Count both mistakes on the decision the product makes (wrongly shown, missed), not only right answers.

## 4. Run on a shared graphics card

1. The card may be needed for something else at any moment: train under a guard that stops on a full-screen program, rests between
   steps, saves every few minutes, and resumes exactly from the last save. Stop only on the guard, never by timer.
2. Log temperature and power with the time every ~10 s to a file that survives a restart, and keep it.
3. `pgrep -f` on an ssh command line matches the shell running it: anchor the pattern (`^…`) or start the process under
   a fixed name (`exec -a <name>`). Every long or remote step gets a deadline or a trigger that wakes you; a silent ssh
   that never returns leaves the host idle.
4. Keep everything in one folder of our own on that machine. Training rows of real messages live on the owner's own
   machines: one copy, readable by the owner only (mode 600), in an ignored folder. Do not delete that copy after a run: the
   next round needs it. On a shared machine, copy the rows in at the start of a run and remove them when the run ends;
   before you remove a copy, check that a full one with the same checksums is on one of the owner's own machines.
   Invented data may stay there.
5. On a Windows host the card's memory also counts against what Windows can promise to programs. Cap the share of the
   card a run may take, log Windows' free virtual memory about every 30 s next to the temperature, and have the
   guard stop the run before it gets low. Measure the first 20 steps before you walk away.
6. Stopping the wrapper does not stop the training it started in its own process group. Check that the old process is gone
   before starting a new one: two runs share the card and the heartbeat file, so neither ends.
7. One card job at a time, and at most one processor job next to it. Plan work that does not need the card (drafts, judging,
   exports) on another machine at the same time.

## 5. Ship

1. The training runtime is not the product runtime. Export early (8-bit ONNX for a Node runtime) and measure size and
   time per answer again there, on named hardware, next to the training runtime's numbers; a figure from PyTorch's
   8-bit is not the shipped figure.
2. Check every quantized build against the full-precision titles on the same messages before timing it. A T5 model
   loses its meaning under the usual 8-bit of weights and activations (most titles change); 8 bits on the weights only,
   with 8-bit compute, keeps nearly every title. **4 bits on the weights only** (blocks of 32) is what ships: about
   a third smaller again, half the memory and no slower. For the writer it needed the training of 3.7; for the
   classifier plain rounding cost one answer in a hundred.
   Export one decoder graph that takes its past keys, not two merged ones, and keep the weights of both graphs in one
   shared file, or the word table is stored twice.
3. Load the exported weights with the library version that trained them, or check the config a newer version wrote
   (a tied output layer read as untied, or the reverse, gives fluent nonsense).
4. A runtime dependency stays out of the default install: the plugin declares it in `notrecode.requires.packages`, and
   enabling the plugin names the install step. The model file comes from a folder setting until the owner decides how
   it is distributed; publishing weights is outward-facing, and weights trained on another provider's outputs need
   that provider's terms read first.
5. The model replaces an operation through a contribution (`contribute(op).impl({ overrides })`), off by default, with
   the same checks as in the judge rounds, and a test on a tiny random-weight model of the same shape.
6. Port the tokenizer to TypeScript and compare the token ids with the original on some hundreds of invented texts,
   several languages included: every one must be equal. Then run the plugin's own code with the real runtime
   on a fleet machine and compare its answers with the Python ones.
7. A slow or missing model never blocks a screen: answer with the plain rules at once, let the model read in the background
   and refresh when it differs. Free the model some minutes after the last use.
8. Measure memory as the peak of the process (on macOS `footprint`), with the runtime's memory arena off and on,
   and again after the model is freed.
9. Publishing: weights, card and licence only, on a private page first; compare each file's checksum with the local one, then
   make it public. Change nothing else in the account.

## 6. What failed, so nobody tries it again

| Tried                                                                                | What happened                                                                           |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| A title model from scratch (a few million weights), four versions                    | Lost to everything, at any amount of data we had                                        |
| More rows of the same kind                                                           | No measurable gain                                                                      |
| Word overlap with the reference as the score                                         | Ranked a model first that every judge put last                                          |
| The usual 8-bit of weights and activations on T5                                     | Most titles changed                                                                     |
| A second ranking run at a higher rate, or a longer 4-bit training of the small model | Level with the shipped model or worse for the judges                                    |
