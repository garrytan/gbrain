defmodule Mix.Tasks.Gbrain.BootstrapTest do
  use ExUnit.Case, async: true

  alias Mix.Tasks.Gbrain.Bootstrap

  # These cover the guards that run *before* any `op` call, so they don't
  # need 1Password. The full fetch+decrypt path is exercised live
  # (`mix gbrain.bootstrap dev`) since it needs real `op` + vault access.

  test "requires an env argument" do
    assert_raise Mix.Error, ~r/Usage:/, fn -> Bootstrap.run([]) end
  end

  test "rejects an unknown env before touching 1Password" do
    assert_raise Mix.Error, ~r/Unknown env/, fn -> Bootstrap.run(["staaging"]) end
  end

  test "names the supported envs and notes test creds ship in the repo" do
    err = assert_raise Mix.Error, fn -> Bootstrap.run(["test"]) end
    assert err.message =~ "dev"
    assert err.message =~ "staging"
    assert err.message =~ "production"
    assert err.message =~ "test creds ship in the repo"
  end

  describe "op_unavailable_message/1 (shown when op isn't installed)" do
    test "gives both the install path and the manual path" do
      msg = Bootstrap.op_unavailable_message("dev")
      assert msg =~ "brew bundle"
      assert msg =~ "op signin"
      # the manual path: copy the master_key field and place it on disk
      assert msg =~ "master_key"
      assert msg =~ "chmod 600"
    end

    test "points at the right on-disk destination per env layout" do
      assert Bootstrap.op_unavailable_message("dev") =~ "config/credentials/dev.key"
      assert Bootstrap.op_unavailable_message("staging") =~ "targets/staging/credentials.key"
    end
  end
end
