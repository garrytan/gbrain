codes = %{
  "a" => "NO_ACTION",
  "r" => "RESTRICT",
  "c" => "CASCADE",
  "n" => "SET_NULL",
  "d" => "SET_DEFAULT"
}

rows =
  GBrain.Repo.query!("""
  SELECT confdeltype::text,
         conrelid::regclass::text,
         confrelid::regclass::text,
         conname
  FROM pg_constraint
  WHERE contype = 'f' AND connamespace = 'public'::regnamespace
  ORDER BY confrelid::regclass::text, conname
  """).rows

IO.puts("== Summary ==")

rows
|> Enum.group_by(fn [code, _, _, _] -> Map.get(codes, code, code) end)
|> Enum.each(fn {action, group} -> IO.puts("  #{action}: #{length(group)}") end)

IO.puts("\n== RESTRICT / NO_ACTION FKs (destroy-bomb risk) ==")

for [code, child, parent, name] <- rows,
    action = Map.get(codes, code, code),
    action in ["RESTRICT", "NO_ACTION"] do
  IO.puts("  #{String.pad_trailing(action, 10)} #{parent} <- #{child}  (#{name})")
end
