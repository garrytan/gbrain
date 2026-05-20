defmodule Mix.Tasks.Gbrain.Attachments.Backfill do
  @moduledoc """
  Backfill inference attachments onto existing harnesses.

      mix gbrain.attachments.backfill          # dry-run
      mix gbrain.attachments.backfill --apply  # write

  Core logic lives in `GBrain.Inference.AttachmentsBackfill` so it's
  callable from both Mix (dev / CI) and Mix-less releases
  (staging / production via `bin/gbrain eval`).

  Per docs/plans/explicit-inference-attachments.md.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Stamp inference attachments for harnesses that don't have them"

  @switches [apply: :boolean]

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)
    apply? = Keyword.get(opts, :apply, false)

    Mix.Task.run("app.start")

    shell = Mix.shell()
    GBrain.Inference.AttachmentsBackfill.run(apply: apply?, io: fn line -> shell.info(line) end)
  end
end
