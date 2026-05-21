defmodule GBrain.ReleaseTest do
  @moduledoc """
  Release-time helpers that run via `bin/gbrain eval/rpc` in
  production. These don't go through Mix, so the tests substitute
  for the eval-time invocation by calling the functions directly.

  Skipped: migrate/0 and rollback/2 — they mutate the test DB.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Release

  import GBrain.TestHelpers

  describe "provision_demo_harnesses/1" do
    test "creates three demo harnesses with the right attachment states" do
      result = Release.provision_demo_harnesses("demo-user@example.com")

      assert %{explorer: explorer_id, byok_keyed: keyed_id, byok_open: open_id} = result

      # All three exist + are distinct
      assert is_integer(explorer_id)
      assert is_integer(keyed_id)
      assert is_integer(open_id)
      assert MapSet.size(MapSet.new([explorer_id, keyed_id, open_id])) == 3

      # Explorer has a :platform attachment (created via record_entitlement)
      assert GBrain.Inference.Keys.resolve_attachment(explorer_id, :anthropic)

      # BYOK-keyed has a :customer attachment
      attach = GBrain.Inference.Keys.resolve_attachment(keyed_id, :anthropic)
      assert attach
      assert GBrain.Inference.Anthropic.Key.customer?(attach.anthropic_key)

      # BYOK-open has NO attachment (demo's "unattached" row)
      assert is_nil(GBrain.Inference.Keys.resolve_attachment(open_id, :anthropic))
      assert is_nil(GBrain.Inference.Keys.resolve_attachment(open_id, :openai))
    end
  end

  describe "mint_assume_url/2" do
    test "returns an error tuple when no user has that email" do
      assert {:error, "No user with email" <> _} =
               Release.mint_assume_url("nobody@nowhere.example", "/workspace")
    end

    test "mints a /dev/assume/:token/visit URL for a known user" do
      user = user_fixture(email: "operator@example.com")

      url = Release.mint_assume_url("operator@example.com", "/workspace/harnesses/57/chats")

      assert is_binary(url)
      assert url =~ "/dev/assume/"
      assert url =~ "/visit/workspace/harnesses/57/chats"
      refute url =~ "operator@example.com"

      # The token in the URL should round-trip through AssumeToken.claim.
      token =
        url
        |> String.split("/dev/assume/")
        |> List.last()
        |> String.split("/visit")
        |> List.first()

      user_id = user.id
      assert {:ok, ^user_id} = GBrain.Accounts.AssumeToken.claim(token)
    end

    test "leading-slash on path is preserved (and added when missing)" do
      _ = user_fixture(email: "withpath@example.com")

      with_slash = Release.mint_assume_url("withpath@example.com", "/workspace")
      no_slash = Release.mint_assume_url("withpath@example.com", "workspace")

      assert with_slash =~ "/visit/workspace"
      assert no_slash =~ "/visit/workspace"
    end
  end
end
