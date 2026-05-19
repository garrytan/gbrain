defmodule GBrainWeb.Gates.Closed do
  @moduledoc """
  HTTP-pipeline shim for the `:closed` gate. The real enforcement lives
  at the auth-callback layer — see `GBrainWeb.Auth.SignupGate` and the
  call sites in `GBrainWeb.Auth.OAuthController` /
  `GBrainWeb.Auth.EmailController`.

  This plug exists to satisfy the manifest's "every gate atom maps to a
  module" invariant (`GBrainWeb.Plugs.Gates.gate_module/1`) so the
  gate name shows up in `mix gbrain.target.gates` reports and validates
  at boot. The gated pipeline doesn't need to do anything for `:closed`:
  signed-in existing users already have access; anonymous users hit
  `/sign-in`, attempt OAuth or email magic-link, and the auth controller
  enforces the gate there.

  If we ever want to also hard-block specific scopes (e.g. so anonymous
  visitors can't even see the workspace LV's chrome before being asked
  to sign in), the redirect logic goes here.
  """

  @behaviour Plug

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts), do: conn
end
