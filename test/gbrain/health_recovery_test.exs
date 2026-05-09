defmodule GBrain.HealthRecoveryTest do
  use ExUnit.Case, async: true

  alias GBrain.HealthRecovery

  describe ":none cases" do
    test ":healthy returns :none" do
      assert :none = HealthRecovery.recommend(%{status: :healthy, layer: nil})
    end

    test ":starting returns :none (boot grace)" do
      assert :none = HealthRecovery.recommend(%{status: :starting, layer: :machine})
    end

    test ":unknown returns :none (let humans investigate)" do
      assert :none = HealthRecovery.recommend(%{status: :unknown, layer: :both})
    end
  end

  describe "app-layer degradation" do
    test "first attempt → :restart_app" do
      assert :restart_app =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :app,
                 restart_app_attempts: 0
               })
    end

    test "second attempt → :restart_app" do
      assert :restart_app =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :app,
                 restart_app_attempts: 1
               })
    end

    test "exhausted attempts → :alert_operator" do
      assert :alert_operator =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :app,
                 restart_app_attempts: 2
               })
    end

    test ":unreachable layer=:app routes to app recovery (not machine)" do
      assert :restart_app =
               HealthRecovery.recommend(%{
                 status: :unreachable,
                 layer: :app,
                 restart_app_attempts: 0
               })
    end
  end

  describe "machine-layer degradation" do
    test "first attempt → :restart_machine" do
      assert :restart_machine =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :machine,
                 restart_machine_attempts: 0
               })
    end

    test "second attempt → :restart_machine" do
      assert :restart_machine =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :machine,
                 restart_machine_attempts: 1
               })
    end

    test "exhausted → :recreate_machine (volume preserved)" do
      assert :recreate_machine =
               HealthRecovery.recommend(%{
                 status: :degraded,
                 layer: :machine,
                 restart_machine_attempts: 2
               })
    end
  end

  describe "both layers broken" do
    test ":degraded layer=:both escalates straight to operator" do
      assert :alert_operator =
               HealthRecovery.recommend(%{status: :degraded, layer: :both})
    end
  end

  describe "missing fields default safely" do
    test "no attempts field → 0, recommends restart" do
      assert :restart_app =
               HealthRecovery.recommend(%{status: :degraded, layer: :app})
    end

    test "no layer → :none (caller bug, fail closed)" do
      assert :none = HealthRecovery.recommend(%{status: :degraded})
    end
  end
end
