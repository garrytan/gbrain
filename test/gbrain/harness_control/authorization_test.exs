defmodule GBrain.HarnessControl.AuthorizationTest do
  @moduledoc """
  Pins the actor → operation → permitted? policy table. Every
  addition to `Authorization` lands a test here describing what
  changed. Default-deny is enforced by the catch-all.
  """

  use ExUnit.Case, async: true

  alias GBrain.HarnessControl.Authorization

  describe "approval_request" do
    test "allowed for every actor", %{} do
      for actor <- [:plugin, :agent, {:user, %{id: 1}}, :system] do
        assert :ok = Authorization.authorize(actor, :approval_request)
      end
    end
  end

  describe "approval_resolve" do
    test "allowed only for users and system" do
      assert :ok = Authorization.authorize({:user, %{id: 1}}, :approval_resolve)
      assert :ok = Authorization.authorize(:system, :approval_resolve)
    end

    test "forbidden for plugin and agent" do
      assert {:error, :forbidden} = Authorization.authorize(:plugin, :approval_resolve)
      assert {:error, :forbidden} = Authorization.authorize(:agent, :approval_resolve)
    end
  end

  describe "approval_await" do
    test "allowed for any caller (plumbing, doesn't change state)" do
      for actor <- [:plugin, :agent, {:user, %{id: 1}}, :system] do
        assert :ok = Authorization.authorize(actor, :approval_await)
      end
    end
  end

  describe "security_audit_record" do
    test "allowed only for :system" do
      assert :ok = Authorization.authorize(:system, :security_audit_record)
    end

    test "forbidden for plugin, agent, and users (boot-audit is system-only)" do
      assert {:error, :forbidden} =
               Authorization.authorize(:plugin, :security_audit_record)

      assert {:error, :forbidden} =
               Authorization.authorize(:agent, :security_audit_record)

      assert {:error, :forbidden} =
               Authorization.authorize({:user, %{id: 1}}, :security_audit_record)
    end
  end

  describe "default deny" do
    test "unknown operation is forbidden for every actor" do
      for actor <- [:plugin, :agent, {:user, %{id: 1}}, :system] do
        assert {:error, :forbidden} =
                 Authorization.authorize(actor, :some_capability_we_havent_built_yet)
      end
    end

    test "unknown actor is forbidden" do
      assert {:error, :forbidden} = Authorization.authorize(:gremlin, :approval_request)
    end
  end
end
