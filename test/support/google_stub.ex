defmodule GBrainTest.OAuth.GoogleStub do
  @moduledoc """
  Test stub for `GBrain.OAuth.Google`. Canned responses configured per-test
  via the process dictionary, so each async test has its own responses and
  nothing leaks between tests.

  Usage in a test:

      GBrainTest.OAuth.GoogleStub.stub_exchange_code({:ok, %{access_token: "t", refresh_token: "r", expires_in: 3600}})
      GBrainTest.OAuth.GoogleStub.stub_fetch_profile({:ok, %{sub: "s1", email: "a@example.com", email_verified: true, name: "A", picture: nil}})
  """

  use Boundary, check: [in: false, out: false]

  def stub_exchange_code(response), do: Process.put(:google_stub_exchange, response)
  def stub_fetch_profile(response), do: Process.put(:google_stub_profile, response)

  def exchange_code(_code, _redirect_uri) do
    Process.get(:google_stub_exchange) ||
      {:ok, %{access_token: "stub-access", refresh_token: "stub-refresh", expires_in: 3600}}
  end

  def fetch_profile(_access_token) do
    Process.get(:google_stub_profile) ||
      {:ok,
       %{
         sub: "stub-sub",
         email: "stub@example.com",
         email_verified: true,
         name: "Stub",
         picture: nil
       }}
  end

  def authorize_url(opts) do
    GBrain.OAuth.Google.authorize_url(opts)
  end
end
