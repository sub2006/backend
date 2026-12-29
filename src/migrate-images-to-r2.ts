import { pool } from './db.js';
import { r2Enabled } from './config.js';
import { uploadImage, type ImageContentType } from './r2.js';

if (!r2Enabled) {
  throw new Error('Set all R2 settings in backend/.env before migrating stored images.');
}

try {
  let productImageCount = 0;
  while (true) {
    const products = await pool.query<{
      product_id: string; store_id: string; content_type: ImageContentType; image_data: Buffer;
    }>(
      `SELECT product_id,store_id,content_type,image_data FROM product_images
       WHERE image_data IS NOT NULL ORDER BY store_id,product_id LIMIT 25`,
    );
    if (products.rowCount === 0) break;
    for (const image of products.rows) {
      const uploaded = await uploadImage(
        'product-images', `${image.store_id}/${image.product_id}`, image.image_data, image.content_type,
      );
      await pool.query(
        `UPDATE product_images
         SET image_data = NULL,image_url = $3,object_key = $4,updated_at = now()
         WHERE product_id = $1 AND store_id = $2`,
        [image.product_id, image.store_id, uploaded.imageUrl, uploaded.objectKey],
      );
      await pool.query('UPDATE products SET image_url = $2 WHERE id = $1', [image.product_id, uploaded.imageUrl]);
      productImageCount += 1;
    }
  }

  let logoCount = 0;
  while (true) {
    const logos = await pool.query<{
      store_id: string; content_type: ImageContentType; image_data: Buffer;
    }>(
      `SELECT store_id,content_type,image_data FROM store_logos
       WHERE image_data IS NOT NULL ORDER BY store_id LIMIT 25`,
    );
    if (logos.rowCount === 0) break;
    for (const logo of logos.rows) {
      const uploaded = await uploadImage('store-logos', logo.store_id, logo.image_data, logo.content_type);
      await pool.query(
        `UPDATE store_logos
         SET image_data = NULL,image_url = $2,object_key = $3,updated_at = now()
         WHERE store_id = $1`,
        [logo.store_id, uploaded.imageUrl, uploaded.objectKey],
      );
      logoCount += 1;
    }
  }

  console.log(`Migrated ${productImageCount} product images and ${logoCount} store logos to R2.`);
} finally {
  await pool.end();
}
