defmodule GStack.ChannelsTest do
  use ExUnit.Case, async: true

  alias GStack.Channels

  test "all/0 returns channels with the full shape" do
    for c <- Channels.all() do
      assert is_atom(c.id)
      assert is_binary(c.title) and c.title != ""
      assert is_binary(c.tagline) and c.tagline != ""
    end
  end

  test "get/1 by atom and string" do
    assert %{id: :gmail} = Channels.get(:gmail)
    assert %{id: :gmail} = Channels.get("gmail")
    assert Channels.get(:does_not_exist) == nil
  end

  test "connected?/2 handles various shapes" do
    refute Channels.connected?(%{}, :gmail)
    refute Channels.connected?(%{"gmail" => %{"connected" => false}}, :gmail)
    assert Channels.connected?(%{"gmail" => %{"connected" => true}}, :gmail)
    assert Channels.connected?(%{"gmail" => true}, :gmail)
  end

  test "split_by_connection returns connected first" do
    {connected, other} =
      Channels.split_by_connection(%{"gmail" => %{"connected" => true}})

    assert Enum.any?(connected, &(&1.id == :gmail))
    refute Enum.any?(other, &(&1.id == :gmail))
  end
end
