# Fixture: .expects(:chat).never on a factory mock — should NOT trigger pre-migration audit
# (this is the CORRECT post-migration pattern)
class FakeTest
  def test_one
    fake = stub_anthropic_adapter
    fake.expects(:chat).never
  end
end
