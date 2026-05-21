defmodule GBrain.Harnesses.OpenClaw.Notes.ReqClientTest do
  @moduledoc """
  Transport-error pins for the hackney-backed Notes HTTP client.
  The happy-path (200 + JSON body) needs a real HTTP server and
  is covered manually + on staging via the Notes integration test.

  Pinning the transport-error case proves the JWT + header
  building runs end-to-end (the call has to assemble before
  hackney rejects the dial).
  """
  use ExUnit.Case, async: true

  alias GBrain.Harnesses.OpenClaw.Notes.ReqClient

  # Use a high port that's almost certainly closed.
  @closed_url "http://127.0.0.1:1/notes"

  describe "get/2" do
    test "returns {:error, {:transport, _}} on dial failure" do
      assert {:error, {:transport, _reason}} = ReqClient.get(@closed_url, jwt: "stub")
    end

    test "requires :jwt option" do
      assert_raise KeyError, fn ->
        ReqClient.get(@closed_url, [])
      end
    end
  end

  describe "post/2" do
    test "returns {:error, {:transport, _}} on dial failure (also encodes JSON body)" do
      assert {:error, {:transport, _reason}} =
               ReqClient.post(@closed_url, jwt: "stub", json: %{key: "value"})
    end

    test "requires :jwt option" do
      assert_raise KeyError, fn ->
        ReqClient.post(@closed_url, json: %{})
      end
    end

    test "requires :json option" do
      assert_raise KeyError, fn ->
        ReqClient.post(@closed_url, jwt: "stub")
      end
    end
  end
end
