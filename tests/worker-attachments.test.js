import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/worker.js';

test('첨부 사진을 가맹점 파일명으로 확정한 뒤 조회·다운로드·삭제한다', async (t) => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const env = {
    GCS_BUCKET_NAME: 'test-bucket',
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'test@example.com',
      private_key: privateKey,
    }),
  };
  const objects = new Map();
  let rejectUpload = false;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'test' });
    assert.equal(url.hostname, 'storage.googleapis.com');
    if (options.method === 'POST') {
      if (rejectUpload) return Response.json({}, { status: 404 });
      objects.set(url.searchParams.get('name'), [options.body, options.headers['Content-Type']]);
      return Response.json({});
    }
    const key = decodeURIComponent(url.pathname.split('/').at(-1));
    if (options.method === 'DELETE')
      return new Response(null, { status: objects.delete(key) ? 204 : 404 });
    const object = objects.get(key);
    return object
      ? new Response(object[0], { headers: { 'Content-Type': object[1] } })
      : Response.json({}, { status: 404 });
  });

  const url = 'https://receipt.test/api/receipt-attachments';
  const receiptId = '12345678-1234-1234-1234-123456789012';
  const bytes = new Uint8Array([1, 2, 3]);
  for (const type of ['image/jpeg', 'image/png', 'image/webp', 'image/tiff']) {
    const form = new FormData();
    form.set('receiptId', receiptId);
    form.set('file', new File([bytes], 'photo', { type }));
    const upload = await worker.fetch(new Request(url, { method: 'POST', body: form }), env);
    assert.equal(upload.status, 200);
    const { key } = await upload.json();
    const finalize = () =>
      worker.fetch(
        new Request(url, {
          method: 'PUT',
          body: JSON.stringify({
            receiptId,
            key,
            merchantName: "㈜테스트 & O'카페",
            amount: '1000',
            receiptDate: '2026-12-02',
          }),
        }),
        env,
      );
    const firstFinalize = await finalize();
    assert.equal(firstFinalize.status, 200);
    // Simulate a lost finalize response by retrying with the original upload key.
    const retry = await finalize();
    assert.equal(retry.status, 200);
    const saved = await retry.json();
    assert.deepEqual(saved, await firstFinalize.json());
    assert.equal(
      (
        await worker.fetch(
          new Request(url, { method: 'DELETE', body: JSON.stringify({ key }) }),
          env,
        )
      ).status,
      200,
    );
    assert.match(saved.fileName, /^\(주\)테스트-&-O'카페_/);

    const photo = await worker.fetch(
      new Request(`${url}?key=${encodeURIComponent(saved.key)}`),
      env,
    );
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('Content-Type'), type);
    assert.match(photo.headers.get('Content-Disposition'), /%28.*%29.*%27/);
    assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), bytes);

    const remove = await worker.fetch(
      new Request(url, { method: 'DELETE', body: JSON.stringify({ key: saved.key }) }),
      env,
    );
    assert.equal(remove.status, 200);
    assert.equal(objects.size, 0);
  }

  rejectUpload = true;
  const form = new FormData();
  form.set('receiptId', receiptId);
  form.set('file', new File([bytes], 'photo.jpg', { type: 'image/jpeg' }));
  const failed = await worker.fetch(new Request(url, { method: 'POST', body: form }), env);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).key, undefined);

  const invalid = await worker.fetch(
    new Request(`${url}?key=${encodeURIComponent(`receipts/${receiptId}/../photo.jpg`)}`),
    env,
  );
  assert.equal(invalid.status, 400);
});
