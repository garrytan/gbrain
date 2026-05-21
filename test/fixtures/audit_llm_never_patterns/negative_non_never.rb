# Fixture: AnthropicAdapter.any_instance.stubs(:chat) but no .never — should NOT trigger
class FakeTest
  def test_one
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "ok" })
  end
end
