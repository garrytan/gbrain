**The nightly quality probe stops failing correct answers: its judges now see the date each question was asked, its reader leaves out history the question did not ask for, a short clause an answer needs no longer counts as padding, and its fixture no longer uses a city label that reads as an unfilled placeholder.**

<!-- behavior-change: nightly_probe_judging_7501 -->

### Fixed
- The probe's judges graded "last month" and "now" against today's clock, because the question date stopped at the reader. `gbrain eval longmemeval` now writes `question_date` on each output row, and `gbrain eval cross-modal --batch` shows it to every judge before the gold answer (#7501).
- The DIRECTNESS guidance now says that one short clause anchoring a relative date to the question date, or naming the fact the answer rests on, is not padding. Hedging, unrelated detail and answering something else still fail (#7501).
- The probe now reads with a new `--reader-mode terse`: the direct prompt with its last sentence asking for only what the question asks, leaving out earlier history, background, extra qualifiers and source citations. The direct reader added a sentence such as "Before that, ... was CEO at ..." and failed directness on correct answers. The `direct` and `notes` prompts are unchanged, so benchmark receipts pinned by their prompt sha still match (#7501).
- Nightly question 5's gold answer was `placeholder-city`, which the reader declined as "looks like a placeholder" on every run. The fixture now uses `harbor-city-example`, in line with its other `-example` labels (#7501, #6627).
