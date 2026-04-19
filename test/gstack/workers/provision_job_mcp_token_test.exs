defmodule GStack.Workers.ProvisionJobMcpTokenTest do
  @moduledoc """
  Focused test for the central-mint bearer-token generation. Kept in its own
  file to avoid colliding with provision_job_test.exs, which depends on
  container/adapter fixtures unrelated to token generation.
  """
  use GStack.DataCase, async: true

  alias GStack.Repo
  alias GStack.Workers.ProvisionJob
  import GStack.TestHelpers

  describe "ensure_mcp_token!/1" do
    test "generates a token when the tenant has none" do
      t = tenant_fixture()
      assert is_nil(t.mcp_token_encrypted)

      t1 = ProvisionJob.ensure_mcp_token!(t)

      assert is_binary(t1.mcp_token_encrypted)
      assert byte_size(t1.mcp_token_encrypted) >= 32

      # Round-trip: re-read from DB to confirm Cloak encryption at rest.
      reloaded = Repo.get!(GStack.Tenants.Tenant, t.id)
      assert reloaded.mcp_token_encrypted == t1.mcp_token_encrypted
    end

    test "is idempotent when the tenant already has a token" do
      t = tenant_fixture()
      t1 = ProvisionJob.ensure_mcp_token!(t)
      first_token = t1.mcp_token_encrypted

      t2 = ProvisionJob.ensure_mcp_token!(t1)

      assert t2.mcp_token_encrypted == first_token
    end

    test "generated tokens are unique across tenants" do
      a = ProvisionJob.ensure_mcp_token!(tenant_fixture())
      b = ProvisionJob.ensure_mcp_token!(tenant_fixture())
      assert a.mcp_token_encrypted != b.mcp_token_encrypted
    end
  end
end
