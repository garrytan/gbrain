defmodule Mix.Tasks.Targets.Edit do
  @moduledoc """
  Decrypt a deploy target's credentials to a tmp file, open in
  $EDITOR, re-encrypt on save.

      mix targets.edit staging
      GBRAIN_TARGET=staging mix targets.edit
      EDITOR=nano mix targets.edit production

  Safety:
    - Tmp file always deleted (try/after), even on editor crash.
    - Edited content is parsed as YAML before re-encrypting; invalid
      YAML aborts the save.
    - No-op detection: unchanged content skips re-encrypt (avoids noisy
      git diffs from rotating IVs).
    - Atomic rename to a unique staging path so concurrent edits can't
      clobber each other.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Edit encrypted credentials for a deploy target"

  @impl Mix.Task
  def run(args) do
    target = GBrain.Targets.CLI.resolve_target!(args)
    GBrain.Targets.CLI.edit(target)
  end
end
