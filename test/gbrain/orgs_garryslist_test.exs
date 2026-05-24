defmodule GBrain.OrgsGarryslistTest do
  use ExUnit.Case, async: false

  alias GBrain.Orgs
  alias GBrain.Orgs.Org

  setup do
    prev = Application.get_env(:gbrain, :garryslist)

    Application.put_env(:gbrain, :garryslist,
      base_url: "https://gl.test",
      api_key: "tok",
      org_domain: "garryslist.org"
    )

    on_exit(fn -> Application.put_env(:gbrain, :garryslist, prev) end)
    :ok
  end

  test "true only when auto_join_domain matches the configured org_domain" do
    assert Orgs.garryslist_org?(%Org{auto_join_domain: "garryslist.org"})
    refute Orgs.garryslist_org?(%Org{auto_join_domain: "example.com"})
  end

  test "false (never raises) for nil org, nil domain, or blank domain" do
    refute Orgs.garryslist_org?(nil)
    refute Orgs.garryslist_org?(%Org{auto_join_domain: nil})
    refute Orgs.garryslist_org?(%Org{auto_join_domain: ""})
  end

  test "tracks the configured domain (not hardcoded)" do
    Application.put_env(:gbrain, :garryslist,
      base_url: "https://gl.test",
      api_key: "tok",
      org_domain: "rosa.test"
    )

    assert Orgs.garryslist_org?(%Org{auto_join_domain: "rosa.test"})
    refute Orgs.garryslist_org?(%Org{auto_join_domain: "garryslist.org"})
  end
end
