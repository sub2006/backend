CREATE INDEX IF NOT EXISTS customers_store_created_id_idx
  ON customers (store_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS orders_store_customer_idx
  ON orders (store_id, customer_id)
  WHERE customer_id IS NOT NULL;
