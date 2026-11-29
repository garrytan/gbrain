-- ontology-sql CI slice: a tiny synthetic wholesale database (made up for this repository; no real data).
-- Built into SQLite at test time; nothing binary is committed.
CREATE TABLE customers (
  customer_id INTEGER PRIMARY KEY,
  customer_name TEXT NOT NULL,
  city TEXT NOT NULL,
  credit_limit REAL
);
CREATE TABLE stock_items (
  stock_item_id INTEGER PRIMARY KEY,
  stock_item_name TEXT NOT NULL,
  unit_price REAL NOT NULL,
  is_chiller_stock INTEGER NOT NULL
);
CREATE TABLE orders (
  order_id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(customer_id),
  order_date TEXT NOT NULL,
  is_backorder INTEGER NOT NULL
);
CREATE TABLE order_lines (
  order_line_id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(order_id),
  stock_item_id INTEGER NOT NULL REFERENCES stock_items(stock_item_id),
  quantity INTEGER NOT NULL,
  unit_price REAL NOT NULL,
  tax_rate REAL NOT NULL
);
INSERT INTO customers VALUES (1,'Tailspin Toys (Head Office)','Lisco',2000.0),(2,'Wingtip Toys (Head Office)','Sinclair',NULL),(3,'Alpine Kites','Lisco',500.0),(4,'Harbor Gifts','Kalamazoo',1500.0);
INSERT INTO stock_items VALUES (1,'USB rocket launcher',25.0,0),(2,'Chocolate frogs 250g',8.5,1),(3,'Packing tape 48mm',3.2,0),(4,'Frozen dumplings 1kg',12.0,1);
INSERT INTO orders VALUES (1,1,'2026-01-05',0),(2,1,'2026-02-11',1),(3,2,'2026-02-14',0),(4,3,'2026-03-01',0),(5,4,'2026-03-09',1),(6,4,'2026-03-20',1);
INSERT INTO order_lines VALUES (1,1,1,4,25.0,0.15),(2,1,3,10,3.2,0.15),(3,2,2,6,8.5,0.10),(4,3,4,3,12.0,0.10),(5,4,1,1,25.0,0.15),(6,4,2,12,8.5,0.10),(7,5,3,40,3.2,0.15),(8,6,4,5,12.0,0.10),(9,6,1,2,25.0,0.15);
