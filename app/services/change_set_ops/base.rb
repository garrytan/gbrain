module ChangeSetOps
  # Shared behavior for every op. An op executes a single typed mutation and
  # returns its inverse op (a hash the executor can later replay verbatim via
  # execute_inverse!). Ops never decide *what* is editable — the executor
  # gates that before dispatch.
  class Base
    def initialize(executor, op, idx:)
      @executor = executor
      @op = op
      @idx = idx
    end

    # Returns the inverse op hash, or nil if the op is self-inverting / no-op.
    def execute!
      raise NotImplementedError
    end

    private

    def table = @op.fetch("table")
    def klass = @executor.klass_for(table)
    def conn  = klass.connection

    # Resolve {"ref" => N} placeholders against PKs assigned earlier in the
    # same change set. deep = recurse into nested hashes/arrays (jsonb entries).
    def resolved(value) = @executor.deep_resolve_refs(value)

    # Reject column names the table doesn't have BEFORE touching ActiveRecord.
    # A hallucinated/typo'd column (e.g. a propose-agent guessing `incumbent`
    # on candidacies) otherwise surfaces as an opaque ActiveModel error; this
    # turns it into a caller-actionable NotEditable the operator/agent can act
    # on.
    def assert_real_columns!(keys)
      unknown = keys.map(&:to_s) - klass.column_names
      return if unknown.empty?

      raise ChangeSetOpExecutor::NotEditable,
        "unknown column(s) for #{table}: #{unknown.join(', ')}"
    end
  end
end
