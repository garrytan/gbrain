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

  defp running_machine!(harness, attrs \\ []) do
    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{harness.id}",
          endpoint_url: "ws://127.0.0.1:18789",
          last_agent_at: DateTime.utc_now(),
          last_agent_status: :ok
        ],
        attrs
      )

    %Machine{
      harness_id: harness.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url],
      last_agent_at: attrs[:last_agent_at],
      last_agent_status: attrs[:last_agent_status]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Notes.list(harness)
    end

    test "errors when the machine has no endpoint_url" do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness, endpoint_url: nil)
      assert {:error, :no_endpoint_url} = Notes.list(harness)
    end

    test "errors when the brain has no openclaw credentials" do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness)
      # No credential inserted → JWT mint fails
      assert {:error, :no_credentials} = Notes.list(harness)
    end
  end

  describe "read/2 — path safety" do
    setup do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness)
      _ = insert_credential!(harness)
      %{harness: harness}
    end

    test "rejects path traversal", %{harness: harness} do
      assert {:error, :unsafe_path} = Notes.read(harness, "../etc/passwd.md")
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/../../etc/passwd.md")
    end

    test "rejects absolute paths", %{harness: harness} do
      assert {:error, :unsafe_path} = Notes.read(harness, "/etc/passwd.md")
    end

    test "rejects non-.md suffixes", %{harness: harness} do
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/x.txt")
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/x")
    end

    test "rejects shell metacharacters", %{harness: harness} do
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/x;rm -rf.md")
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/x`whoami`.md")
      assert {:error, :unsafe_path} = Notes.read(harness, "watches/x$(id).md")
    end
  end
end
