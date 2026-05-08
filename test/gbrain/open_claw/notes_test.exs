defmodule GBrain.OpenClaw.NotesTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Machine
  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.Notes
  alias GBrain.Repo

  # The Notes module reads its HTTP client from compile-time config.
  # We can't override compile_env at runtime, so the tests below
  # don't actually swap in a stub — they exercise the URL/path
  # logic that runs *before* the HTTP call (path safety, endpoint
  # derivation, JWT minting requirements). Live HTTP is exercised
  # in the M3.5 end-to-end roll.
  #
  # If we ever want runtime-swappable client substitution, change
  # the lookup in `lib/gbrain/open_claw/notes.ex` to
  # `Application.get_env/3` (no `compile_env`).

  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{brain.id}",
          endpoint_url: "ws://127.0.0.1:18789",
          last_agent_at: DateTime.utc_now(),
          last_agent_status: :ok
        ],
        attrs
      )

    %Machine{
      harness_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url],
      last_agent_at: attrs[:last_agent_at],
      last_agent_status: attrs[:last_agent_status]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(brain) do
    %{harness_id: brain.id, auth_token: "shared-secret-#{brain.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      brain = brain_fixture(org_fixture())
      assert {:error, :no_machine} = Notes.list(brain)
    end

    test "errors when the machine has no endpoint_url" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain, endpoint_url: nil)
      assert {:error, :no_endpoint_url} = Notes.list(brain)
    end

    test "errors when the brain has no openclaw credentials" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)
      # No credential inserted → JWT mint fails
      assert {:error, :no_credentials} = Notes.list(brain)
    end
  end

  describe "read/2 — path safety" do
    setup do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)
      _ = insert_credential!(brain)
      %{brain: brain}
    end

    test "rejects path traversal", %{brain: brain} do
      assert {:error, :unsafe_path} = Notes.read(brain, "../etc/passwd.md")
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/../../etc/passwd.md")
    end

    test "rejects absolute paths", %{brain: brain} do
      assert {:error, :unsafe_path} = Notes.read(brain, "/etc/passwd.md")
    end

    test "rejects non-.md suffixes", %{brain: brain} do
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/x.txt")
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/x")
    end

    test "rejects shell metacharacters", %{brain: brain} do
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/x;rm -rf.md")
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/x`whoami`.md")
      assert {:error, :unsafe_path} = Notes.read(brain, "watches/x$(id).md")
    end
  end
end
