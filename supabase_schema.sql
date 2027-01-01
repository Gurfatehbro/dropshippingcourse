-- Run this once in your Supabase SQL Editor (https://rhdeajwgskgdepalgbsg.supabase.co)
CREATE TABLE IF NOT EXISTS public.orders (
  id TEXT PRIMARY KEY,
  order_id TEXT,
  razorpay_order_id TEXT,
  name TEXT NOT NULL DEFAULT 'Guest',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  amount NUMERIC DEFAULT 199,
  status TEXT DEFAULT 'ABANDONED',
  contacted BOOLEAN DEFAULT FALSE,
  notes TEXT DEFAULT '',
  payment_id TEXT,
  date TIMESTAMPTZ DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_date ON public.orders (date DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON public.orders (status);

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow API access to orders" ON public.orders;
CREATE POLICY "Allow API access to orders"
  ON public.orders
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);
