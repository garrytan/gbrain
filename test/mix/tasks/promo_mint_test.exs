defmodule Mix.Tasks.Gbrain.Promo.MintTest do
  @moduledoc """
  `mix gbrain.promo.mint` mints comp-trial promo URLs. Pin the
  happy path (1 URL minted, prints + persists a PromoLink row) +
  the Mix.raise bails.
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO

  alias GBrain.Promos.PromoLink
  alias GBrain.Repo
  alias Mix.Tasks.Gbrain.Promo.Mint

  setup do
    prior = %{
      count: System.get_env("COUNT"),
      label: System.get_env("LABEL"),
      plan: System.get_env("PLAN"),
      trial: System.get_env("TRIAL_DAYS"),
      base: System.get_env("BASE_URL")
    }

    on_exit(fn ->
      for {k, v} <-
            [
              {"COUNT", prior.count},
              {"LABEL", prior.label},
              {"PLAN", prior.plan},
              {"TRIAL_DAYS", prior.trial},
              {"BASE_URL", prior.base}
            ] do
        if v, do: System.put_env(k, v), else: System.delete_env(k)
      end
    end)

    :ok
  end

  describe "run/1" do
    test "unknown PLAN → Mix.raise" do
      System.put_env("PLAN", "no-such-plan")

      assert_raise Mix.Error, ~r/Unknown PLAN=no-such-plan/, fn ->
        capture_io(fn -> Mint.run([]) end)
      end
    end

    test "non-integer COUNT → Mix.raise" do
      System.put_env("COUNT", "abc")

      assert_raise Mix.Error, ~r/COUNT must be a non-negative integer/, fn ->
        Mint.run([])
      end
    end

    test "default run: mints one bring-your-own-key link, prints URL" do
      System.delete_env("COUNT")
      System.delete_env("PLAN")
      System.delete_env("LABEL")
      System.put_env("BASE_URL", "https://test.local")

      before = Repo.aggregate(PromoLink, :count, :id)

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mint.run([])
        end)

      assert out =~ "Minting 1 bring-your-own-key promo link"
      assert out =~ "https://test.local/gratis/"

      assert Repo.aggregate(PromoLink, :count, :id) == before + 1
    end

    test "COUNT=N mints N links" do
      System.put_env("COUNT", "3")
      System.put_env("BASE_URL", "https://test.local")

      before = Repo.aggregate(PromoLink, :count, :id)

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mint.run([])
        end)

      assert out =~ "Minting 3 bring-your-own-key promo link"

      links = String.split(out, "\n") |> Enum.filter(&String.contains?(&1, "/gratis/"))
      assert length(links) == 3

      assert Repo.aggregate(PromoLink, :count, :id) == before + 3
    end

    test "honors LABEL on the minted rows" do
      System.put_env("COUNT", "1")
      System.put_env("LABEL", "hackathon-2026")
      System.put_env("BASE_URL", "https://test.local")

      capture_io(fn -> Mint.run([]) end)

      latest =
        PromoLink
        |> Ecto.Query.last(:inserted_at)
        |> Repo.one()

      assert latest.label == "hackathon-2026"
    end
  end
end
