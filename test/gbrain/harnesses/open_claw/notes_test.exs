defmodule GBrain.Harnesses.OpenClaw.NotesTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes
  alias GBrain.Repo

  # The Notes module reads its HTTP client from compile-time config.
  # We can't override compile_env at runtime, so the tests below
  # don't actually swap in a stub — they exercise the URL/path
  # logic that runs *before* the HTTP call (path safety, endpoint
  # derivation, JWT minting requirements). Live HTTP is exercised
  # in the M3.5 end-to-end roll.

  defp running_machine!(harness, attrs \\ []) do
    {:ok, machine} =
      %{
        adapter: Keyword.get(attrs, :adapter, :docker),
        status: Keyword.get(attrs, :status, :running)
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    machine =
      case Keyword.get(attrs, :external_id, "gbrain-machine-#{machine.id}") do
        nil ->
          machine

        ext ->
          {:ok, m} = machine |> Machine.external_id_changeset(ext) |> Repo.update()
          m
      end

    machine =
      case Keyword.get(attrs, :endpoint_url, "ws://127.0.0.1:18789") do
        nil ->
          machine

        url ->
          {:ok, m} = machine |> Machine.endpoint_url_changeset(url) |> Repo.update()
          m
      end

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp reload(harness), do: Repo.reload!(harness)

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Notes.list(harness)
    end

    test "errors when the machine has no endpoint_url" do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness, endpoint_url: nil)
      assert {:error, :no_endpoint_url} = Notes.list(reload(harness))
    end

    test "errors when the brain has no openclaw credentials" do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness)
      # No credential inserted → JWT mint fails
      assert {:error, :no_credentials} = Notes.list(reload(harness))
    end
  end

  describe "read/2 — path safety" do
    setup do
      harness = harness_fixture(org_fixture())
      _ = running_machine!(harness)
      _ = insert_credential!(harness)
      %{harness: reload(harness)}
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
