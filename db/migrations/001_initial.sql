CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL,
  email text NOT NULL UNIQUE,
  phone text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  business_type text NOT NULL DEFAULT 'Grocery / Supermarket',
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  city text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT '',
  postal_code text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'INR',
  data_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('Owner', 'Manager', 'Cashier')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, store_id)
);

CREATE TABLE staff_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('Manager', 'Cashier')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name text NOT NULL,
  sku text NOT NULL,
  barcode text NOT NULL DEFAULT '',
  category text NOT NULL,
  unit text NOT NULL,
  cost numeric(14, 3) NOT NULL CHECK (cost >= 0),
  price numeric(14, 3) NOT NULL CHECK (price >= 0),
  stock numeric(14, 3) NOT NULL DEFAULT 0 CHECK (stock >= 0),
  low_stock numeric(14, 3) NOT NULL DEFAULT 10 CHECK (low_stock >= 0),
  image_url text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, sku)
);
CREATE INDEX products_store_name_idx ON products (store_id, name);
CREATE INDEX products_store_barcode_idx ON products (store_id, barcode) WHERE barcode <> '';

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name text NOT NULL,
  phone text NOT NULL,
  customer_group text NOT NULL DEFAULT 'Regular'
    CHECK (customer_group IN ('Regular', 'Loyalty', 'VIP')),
  active boolean NOT NULL DEFAULT true,
  points integer NOT NULL DEFAULT 0 CHECK (points >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, phone)
);
CREATE INDEX customers_store_name_idx ON customers (store_id, name);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  order_number text NOT NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name text NOT NULL DEFAULT '',
  customer_phone text NOT NULL DEFAULT '',
  channel text NOT NULL DEFAULT 'Walk-in Sale'
    CHECK (channel IN ('Walk-in Sale', 'Home Delivery', 'Online Order', 'Smart Khata')),
  status text NOT NULL DEFAULT 'Completed'
    CHECK (status IN ('Pending', 'Completed', 'Cancelled')),
  payment_method text NOT NULL
    CHECK (payment_method IN ('Cash', 'UPI', 'Card', 'Other', 'Credit')),
  payment_status text NOT NULL
    CHECK (payment_status IN ('Paid', 'Pending', 'Credit')),
  subtotal numeric(14, 2) NOT NULL CHECK (subtotal >= 0),
  discount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  tax numeric(14, 2) NOT NULL DEFAULT 0 CHECK (tax >= 0),
  total numeric(14, 2) NOT NULL CHECK (total >= 0),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, order_number)
);
CREATE INDEX orders_store_date_idx ON orders (store_id, created_at DESC);
CREATE INDEX orders_store_status_idx ON orders (store_id, status, created_at DESC);

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  product_name text NOT NULL,
  sku text NOT NULL DEFAULT '',
  unit text NOT NULL,
  quantity numeric(14, 3) NOT NULL CHECK (quantity > 0),
  unit_price numeric(14, 3) NOT NULL CHECK (unit_price >= 0),
  cost_snapshot numeric(14, 3) NOT NULL DEFAULT 0 CHECK (cost_snapshot >= 0),
  line_total numeric(14, 2) NOT NULL CHECK (line_total >= 0)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  movement_type text NOT NULL CHECK (movement_type IN ('Opening', 'Stock In', 'Stock Out', 'Sale', 'Sale Reversal')),
  quantity numeric(14, 3) NOT NULL CHECK (quantity <> 0),
  reason text NOT NULL DEFAULT '',
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_store_date_idx ON stock_movements (store_id, created_at DESC);
CREATE INDEX stock_movements_product_idx ON stock_movements (product_id, created_at DESC);

CREATE TABLE store_settings (
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  section text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, section)
);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL UNIQUE REFERENCES stores(id) ON DELETE CASCADE,
  plan text NOT NULL DEFAULT 'Business'
    CHECK (plan IN ('Starter', 'Business', 'Enterprise')),
  cadence text NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('monthly', 'yearly')),
  status text NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial', 'pending_payment', 'active', 'cancelled')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  title text NOT NULL,
  body text NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_store_date_idx ON notifications (store_id, created_at DESC);

CREATE FUNCTION bump_store_data_version() RETURNS trigger AS $$
DECLARE
  affected_store uuid;
BEGIN
  affected_store := COALESCE(NEW.store_id, OLD.store_id);
  UPDATE stores SET data_version = data_version + 1 WHERE id = affected_store;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER products_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON products
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER customers_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON customers
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER orders_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON orders
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER stock_movements_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER settings_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON store_settings
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER subscriptions_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON subscriptions
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER memberships_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON memberships
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
CREATE TRIGGER staff_invites_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON staff_invites
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
