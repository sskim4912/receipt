import React, { useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { firebaseConfig } from './firebase-config.js';
import { FirestoreRest } from './lib/firestore-rest.js';
import { ReceiptRepository } from './lib/repository.js';
import { inspectPhoto } from './lib/photo.js';
import { recognizeReceipt } from './lib/cloud-vision.js';
import {
  deleteReceiptAttachment,
  finalizeReceiptAttachment,
  makeReceiptFileName,
  receiptAttachmentUrl,
  uploadReceiptAttachment,
} from './lib/attachments.js';
import {
  STATUSES,
  INPUT_SOURCES,
  METHODS,
  CATEGORIES,
  LABELS,
  EMPTY_CORE,
  EMPTY_EXTRAS,
  validateInput,
  inputError,
  money,
  display,
  toForm,
  filterReceipts,
  csv,
} from './lib/domain.js';
import { makeGate, verifyGate } from './lib/admin-gate.js';
import { Icon, Modal, Field, ErrorBox } from './ui.jsx';
import { EasConnection } from './eas-connection.jsx';
import { AdminSortButton, AdminSortHeader } from './admin-sort.jsx';
import { ADMIN_SORT_COLUMNS, inputStatusLabel, sortAdminReceipts } from './lib/admin-sort.js';
import './styles.css';
const repo = new ReceiptRepository(new FirestoreRest(firebaseConfig));
const statusKeys = Object.keys(STATUSES);
function Badge({ status, inputSource, showInputSource = false }) {
  const source = INPUT_SOURCES[inputSource] ? inputSource : 'manual';
  const label =
    showInputSource && status === 'manual_review'
      ? inputStatusLabel({ status, inputSource })
      : STATUSES[status] || '확인필요';
  return (
    <span
      className={`badge status-${statusKeys.indexOf(status)}${showInputSource && status === 'manual_review' ? ` input-source-${source}` : ''}`}
    >
      {label}
    </span>
  );
}
function formatAmountInput(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function makeZip(files) {
  const encoder = new TextEncoder();
  const table = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const localParts = [], centralParts = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const bytes = file.bytes;
    const crc = crc32(bytes);
    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, time, true);
    localView.setUint16(12, date, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, bytes.length, true);
    localView.setUint32(22, bytes.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);
    localParts.push(local, bytes);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, time, true);
    centralView.setUint16(14, date, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, bytes.length, true);
    centralView.setUint32(24, bytes.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);
    centralParts.push(central);
    offset += local.length + bytes.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
}
function Summary({ core, extras }) {
  return (
    <dl className="core-summary">
      {['merchantName', 'receiptDate', 'amount'].map((k) => (
        <div key={k}>
          <dt>{LABELS[k]}</dt>
          <dd>{k === 'amount' ? money(core.amount) : core[k] || '확인불가'}</dd>
        </div>
      ))}
      {extras &&
        ['employeeName', 'attendeeCount', 'purpose', 'location'].map((k) => (
          <div key={k}>
            <dt>{LABELS[k]}</dt>
            <dd>{extras[k] || '확인불가'}</dd>
          </div>
        ))}
    </dl>
  );
}
function CoreFields({ value, onChange, team = false, simple = false }) {
  const amountInput = useRef(null);
  const set = (k, v) => onChange({ ...value, [k]: v });
  function setFormattedAmount(input) {
    const cursor = input.selectionStart ?? input.value.length;
    const digitsBeforeCursor = input.value.slice(0, cursor).replace(/\D/g, '').length;
    const digits = input.value.replace(/\D/g, '');
    const formatted = formatAmountInput(digits);
    set('amount', digits);
    requestAnimationFrame(() => {
      let position = 0;
      let digitCount = 0;
      while (position < formatted.length && digitCount < digitsBeforeCursor) {
        if (/\d/.test(formatted[position])) digitCount += 1;
        position += 1;
      }
      amountInput.current?.setSelectionRange(position, position);
    });
  }
  const keys = simple
    ? ['merchantName', 'amount', 'receiptDate']
    : ['merchantName', 'businessNumber', 'receiptDate', 'amount', 'approvalNumber'];
  return (
    <>
      <div className="form-grid">
        {keys.map((k) => (
          <Field
            key={k}
            label={LABELS[k]}
            required={
              !team &&
              (simple
                ? ['merchantName', 'amount', 'receiptDate'].includes(k)
                : !['businessNumber', 'approvalNumber'].includes(k))
            }
            hint={
              k === 'businessNumber'
                ? '영수증에 없으면 비워두세요.'
                : k === 'approvalNumber'
                  ? '자동 인식되며, 읽히지 않아도 등록 가능합니다.'
                  : undefined
            }
          >
            <input
              ref={k === 'amount' ? amountInput : undefined}
              name={k}
              aria-label={k === 'approvalNumber' ? '승인번호' : LABELS[k]}
              type={k === 'receiptDate' ? 'date' : 'text'}
              inputMode={['amount', 'approvalNumber'].includes(k) ? 'numeric' : undefined}
              value={k === 'amount' ? formatAmountInput(value[k]) : value[k]}
              required={
                !team &&
                (simple
                  ? ['merchantName', 'amount', 'receiptDate'].includes(k)
                  : !['businessNumber', 'approvalNumber'].includes(k))
              }
              disabled={
                k === 'approvalNumber' &&
                (team ? value.approvalState !== 'present' : value.approvalState === 'absent')
              }
              maxLength={k === 'merchantName' ? 160 : k === 'approvalNumber' ? 40 : undefined}
              pattern={k === 'amount' ? '[0-9,]+' : undefined}
              onChange={(e) => {
                const next = e.target.value;
                if (k === 'approvalNumber')
                  onChange({
                    ...value,
                    approvalNumber: next,
                    approvalState: next ? 'present' : 'unreadable',
                  });
                else if (k === 'amount') setFormattedAmount(e.currentTarget);
                else set(k, next);
              }}
            />
          </Field>
        ))}
      </div>
      {!simple && (
        <>
          {team ? (
            <label className="field">
              <span>승인번호 상태</span>
              <select
                aria-label="승인번호 상태"
                value={value.approvalState}
                onChange={(e) =>
                  onChange({
                    ...value,
                    approvalState: e.target.value,
                    approvalNumber: e.target.value === 'present' ? value.approvalNumber : '',
                  })
                }
              >
                <option value="unreadable">확인불가</option>
                <option value="present">승인번호 있음 (직접 입력)</option>
                <option value="absent">영수증에 승인번호 자체가 없음</option>
              </select>
            </label>
          ) : (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={value.approvalState === 'absent'}
                onChange={(e) =>
                  onChange({
                    ...value,
                    approvalState: e.target.checked ? 'absent' : 'unreadable',
                    approvalNumber: '',
                  })
                }
              />
              영수증에 승인번호 자체가 없습니다.
            </label>
          )}
          {!team && (
            <p className="muted">
              승인번호는 자동으로 읽히면 입력됩니다. 읽히지 않거나 영수증에 없으면 비워둘 수
              있습니다.
            </p>
          )}
          {team && (
            <p className="muted">
              읽을 수 없는 값은 비워두세요. 승인번호가 흐려서 읽지 못한 경우에는 ‘없음’을 선택하지
              마세요.
            </p>
          )}
          <details className="optional-fields">
            <summary>추가 영수증 정보 (선택)</summary>
            <div className="form-grid two-column">
              <Field label="분류">
                <select
                  aria-label="분류"
                  value={value.category}
                  onChange={(e) => set('category', e.target.value)}
                >
                  {CATEGORIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </Field>
              {['paymentMethod', 'supplyAmount', 'vatAmount', 'cardLast4', 'items'].map((k) => (
                <label className="field" key={k}>
                  <span>{LABELS[k]}</span>
                  <input
                    aria-label={LABELS[k]}
                    type={k === 'receiptTime' ? 'time' : 'text'}
                    value={value[k]}
                    inputMode={
                      ['supplyAmount', 'vatAmount', 'cardLast4'].includes(k) ? 'numeric' : undefined
                    }
                    maxLength={k === 'cardLast4' ? 4 : k === 'items' ? 1000 : 160}
                    placeholder={k === 'cardLast4' ? '마지막 4자리만 입력' : undefined}
                    onChange={(e) => set(k, e.target.value)}
                  />
                </label>
              ))}
            </div>
          </details>
        </>
      )}
    </>
  );
}
function ExtraFields({ value, onChange, includeMemo = false }) {
  const set = (k, v) => onChange({ ...value, [k]: v });
  return (
    <>
      <div className="form-grid">
        <Field label="실제 사용자(당사 임직원)" requiredTone="danger">
          <input
            name="employeeName"
            aria-label="실제 사용자"
            value={value.employeeName}
            placeholder="예) 김성석"
            required
            maxLength={160}
            onChange={(e) => set('employeeName', e.target.value)}
          />
        </Field>
        <Field
          label="참석 인원수"
          requiredTone="danger"
          hint={
            value.attendeeCount && !/^(?:[1-9]|[1-9]\d)$/.test(value.attendeeCount)
              ? '참석 인원수는 1~99 사이의 숫자만 입력해주세요.'
              : '1~99명 · 숫자만 입력'
          }
        >
          <input
            name="attendeeCount"
            aria-label="참석 인원수"
            inputMode="numeric"
            pattern="[1-9][0-9]?"
            aria-invalid={!!value.attendeeCount && !/^(?:[1-9]|[1-9]\d)$/.test(value.attendeeCount)}
            value={value.attendeeCount}
            placeholder="예) 1"
            required
            maxLength={8}
            onChange={(e) => set('attendeeCount', e.target.value)}
          />
        </Field>
        <Field label="구체적인 사용 목적" requiredTone="danger">
          <input
            name="purpose"
            aria-label="구체적인 사용 목적"
            value={value.purpose}
            placeholder="예) 관리팀 회식"
            required
            maxLength={1000}
            onChange={(e) => set('purpose', e.target.value)}
          />
        </Field>
        <Field label="사용장소" requiredTone="danger">
          <input
            name="location"
            aria-label="사용장소"
            value={value.location}
            placeholder="예) 대산읍"
            required
            maxLength={160}
            onChange={(e) => set('location', e.target.value)}
          />
        </Field>
        <label className="field">
          <span>사번 (선택)</span>
          <input
            aria-label="사번"
            value={value.employeeId}
            maxLength={40}
            placeholder="동명이인 구분이 필요하면 입력"
            onChange={(e) => set('employeeId', e.target.value)}
          />
        </label>
        {includeMemo && (
          <label className="field">
            <span>메모 (선택)</span>
            <textarea
              aria-label="메모"
              value={value.memo}
              maxLength={1000}
              onChange={(e) => set('memo', e.target.value)}
            />
          </label>
        )}
      </div>
    </>
  );
}
function PhotoCapture({ photo, onChange, ocrMessage, disabled }) {
  const [large, setLarge] = useState(false);
  const camera = useRef(null);
  return (
    <div className="photo-panel">
      {photo ? (
        <button
          className="preview-button"
          onClick={() => setLarge(true)}
          aria-label="현재 사진 확대"
          type="button"
        >
          <img className="receipt-photo" src={photo.url} alt="영수증 사진 미리보기" />
        </button>
      ) : null}
      {photo?.uploadState && (
        <p className={`attachment-save-state ${photo.uploadState}`} role="status">
          {photo.uploadState === 'uploading'
            ? '사진을 서버에 저장하는 중입니다.'
            : photo.uploadState === 'saved'
              ? '사진이 서버에 저장되었습니다.'
              : '사진 저장에 실패했습니다. 등록 시 다시 시도합니다.'}
        </p>
      )}
      <input
        ref={camera}
        className="visually-hidden"
        type="file"
        accept="image/*"
        capture="environment"
        aria-label="영수증 사진 촬영"
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) onChange(file);
        }}
      />
      <button
        className="button secondary full photo-capture-button"
        type="button"
        disabled={disabled}
        onClick={() => camera.current?.click()}
      >
        <Icon name="camera" size={19} />
        {photo ? '다시 촬영 버튼' : '영수증 사진 촬영 버튼'}
      </button>
      {ocrMessage && (
        <p className="ocr-status" role="status">
          {ocrMessage}
        </p>
      )}
      {large && photo && (
        <Modal title="현재 영수증 사진" wide onClose={() => setLarge(false)}>
          <img className="modal-image" src={photo.url} alt="현재 영수증 확대" />
        </Modal>
      )}
    </div>
  );
}
const EMPTY_DRAFT = {
  core: EMPTY_CORE,
  extras: EMPTY_EXTRAS,
  ocrFields: [],
  ocrLocation: false,
  inputSource: 'manual',
};
const OCR_REQUIRED_FIELDS = ['merchantName', 'amount', 'receiptDate'];

function App() {
  const [screen, setScreen] = useState('manual'),
    [login, setLogin] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [draft, setDraft] = useState(EMPTY_DRAFT),
    [inspectingPhoto, setInspectingPhoto] = useState(false),
    [photo, setPhoto] = useState(null),
    [ocrMessage, setOcrMessage] = useState(''),
    [saved, setSaved] = useState(null),
    [deleteDraft, setDeleteDraft] = useState(false);
  const { core, extras, inputSource } = draft;
  const lock = useRef(false),
    photoSelection = useRef(0),
    attachmentKey = useRef(null),
    attachmentCleanup = useRef(null),
    ocrRequest = useRef(null),
    attachmentUpload = useRef(null),
    coreEditVersion = useRef(0),
    attachmentRequest = useRef(0),
    requestId = useRef(crypto.randomUUID());
  const photoUrl = photo?.url;
  useEffect(
    () => () => {
      if (photoUrl) URL.revokeObjectURL(photoUrl);
    },
    [photoUrl],
  );
  useEffect(() => () => ocrRequest.current?.abort(), []);
  function reset() {
    photoSelection.current++;
    attachmentRequest.current++;
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    attachmentUpload.current = null;
    if (attachmentKey.current) deleteReceiptAttachment(attachmentKey.current).catch(() => {});
    attachmentKey.current = null;
    attachmentCleanup.current = null;
    setInspectingPhoto(false);
    setScreen('manual');
    setPhoto(null);
    setOcrMessage('');
    setDraft(EMPTY_DRAFT);
    setError('');
    setSaved(null);
    requestId.current = crypto.randomUUID();
  }
  async function handlePhoto(file) {
    if (lock.current) return;
    const selection = ++photoSelection.current;
    setInspectingPhoto(true);
    let value;
    try {
      value = await inspectPhoto(file);
    } catch (error) {
      if (selection === photoSelection.current) setError(error.message);
      return;
    } finally {
      if (selection === photoSelection.current) setInspectingPhoto(false);
    }
    if (selection !== photoSelection.current) {
      URL.revokeObjectURL(value.url);
      return;
    }

    const generation = ++attachmentRequest.current;
    const coreEditVersionAtStart = coreEditVersion.current;
    ocrRequest.current?.abort();
    const previousKey = attachmentKey.current;
    if (previousKey) {
      const deletion = deleteReceiptAttachment(previousKey).catch(() => {});
      attachmentCleanup.current = Promise.all([attachmentCleanup.current, deletion]);
    }
    attachmentKey.current = null;
    setPhoto({ ...value, attachment: null, uploadState: 'uploading' });
    setDraft((current) => ({
      ...current,
      core: {
        ...current.core,
        ...Object.fromEntries(current.ocrFields.map((key) => [key, EMPTY_CORE[key]])),
      },
      extras: current.ocrLocation ? { ...current.extras, location: '' } : current.extras,
      ocrFields: [],
      ocrLocation: false,
      inputSource: 'manual',
    }));
    setError('');
    const controller = new AbortController();
    ocrRequest.current = controller;
    setOcrMessage('영수증을 판독하고 있습니다. 인식된 항목은 먼저 입력됩니다…');
    const uploadPromise = uploadReceiptAttachment(value.file, {
      receiptId: requestId.current,
    }).then(
      (attachment) => {
        if (generation !== attachmentRequest.current) {
          deleteReceiptAttachment(attachment.key).catch(() => {});
          return null;
        }
        attachmentKey.current = attachment.key;
        setPhoto((current) =>
          current?.file === value.file ? { ...current, attachment, uploadState: 'saved' } : current,
        );
        return attachment;
      },
      (uploadError) => {
        if (generation === attachmentRequest.current) {
          setPhoto((current) =>
            current?.file === value.file ? { ...current, uploadState: 'error' } : current,
          );
          setError(uploadError?.message || '영수증 사진을 서버에 저장하지 못했습니다.');
        }
        return null;
      },
    );
    attachmentUpload.current = { file: value.file, promise: uploadPromise };

    try {
      const recognized = await recognizeReceipt(value.file, { signal: controller.signal });
      if (generation !== attachmentRequest.current || controller.signal.aborted) return;
      const extracted = Object.values(recognized).some(Boolean);
      const coreWasEdited = coreEditVersion.current !== coreEditVersionAtStart;
      const { location, ...coreValues } = recognized;
      setDraft((current) => {
        const extractedCore = Object.fromEntries(
          Object.entries(coreValues).filter(([key, fieldValue]) => fieldValue && !current.core[key]),
        );
        if (extractedCore.approvalNumber) extractedCore.approvalState = 'present';
        const ocrLocation = Boolean(location && !current.extras.location);
        return {
          core: { ...current.core, ...extractedCore },
          extras: ocrLocation ? { ...current.extras, location } : current.extras,
          ocrFields: Object.keys(extractedCore),
          ocrLocation,
          inputSource:
            !coreWasEdited && OCR_REQUIRED_FIELDS.every((key) => extractedCore[key])
              ? 'ocr'
              : 'manual',
        };
      });
      setOcrMessage(
        extracted
          ? '인식된 항목을 빈 입력란에 넣었습니다.\n원본과 대조해 확인해주세요.'
          : '읽을 수 있는 항목을 찾지 못했습니다. 이상한 값은 넣지 않았으니 직접 입력해주세요.',
      );
    } catch (err) {
      if (generation !== attachmentRequest.current || controller.signal.aborted) return;
      setOcrMessage(
        `영수증 판독에 실패했습니다. 사진을 확인하며 직접 입력해주세요. (${err.message})`,
      );
    }
  }
  function navigate(next) {
    if (busy) return;
    if (
      Object.values(core).some((v, i) => v && v !== Object.values(EMPTY_CORE)[i]) ||
      Object.values(extras).some(Boolean) ||
      Boolean(photo)
    ) {
      setDeleteDraft(next);
      return;
    }
    setScreen(next);
    setError('');
  }
  function updateCore(next) {
    const changed = Object.keys(next).filter((key) => next[key] !== core[key]);
    const primaryEdited = OCR_REQUIRED_FIELDS.some((key) => changed.includes(key));
    if (primaryEdited) coreEditVersion.current++;
    setDraft((current) => ({
      ...current,
      core: { ...current.core, ...Object.fromEntries(changed.map((key) => [key, next[key]])) },
      ocrFields: current.ocrFields.filter((key) => !changed.includes(key)),
      inputSource: primaryEdited ? 'manual' : current.inputSource,
    }));
  }
  function updateExtras(next) {
    const changed = Object.keys(next).filter((key) => next[key] !== extras[key]);
    setDraft((current) => ({
      ...current,
      extras: { ...current.extras, ...Object.fromEntries(changed.map((key) => [key, next[key]])) },
      ocrLocation: current.ocrLocation && !changed.includes('location'),
    }));
  }
  function focusEntryField(name) {
    if (!name) return;
    requestAnimationFrame(() => {
      const field = document.querySelector(`[name="${name}"]`);
      if (!field) return;
      field.scrollIntoView({ behavior: 'smooth', block: 'center' });
      field.focus({ preventScroll: true });
    });
  }
  function confirm(e) {
    e.preventDefault();
    if (inspectingPhoto) return;
    const requiredEntries = [
      { name: 'merchantName', label: '업체명', value: core.merchantName },
      { name: 'amount', label: '영수금액', value: core.amount },
      { name: 'receiptDate', label: '사용일자', value: core.receiptDate },
      { name: 'employeeName', label: '실제 사용자(당사 임직원)', value: extras.employeeName },
      { name: 'attendeeCount', label: '참석 인원수', value: extras.attendeeCount },
      { name: 'purpose', label: '구체적인 사용 목적', value: extras.purpose },
      { name: 'location', label: '사용장소', value: extras.location },
    ];
    const missing = requiredEntries.find(({ value }) => !String(value || '').trim());
    if (missing) {
      setError(`${missing.label}을(를) 입력해주세요.`);
      focusEntryField(missing.name);
      return;
    }
    try {
      validateInput(core, extras);
      setError('');
      setScreen('confirm');
    } catch (err) {
      setError(inputError(err));
      const issueField = err?.issues?.find((issue) => issue.path?.length)?.path?.[0];
      focusEntryField(issueField || (String(err.message).includes('영수금액') ? 'amount' : ''));
    }
  }
  let valid = false;
  try {
    validateInput(core, extras);
    valid = true;
  } catch {}
  async function register(e) {
    e.preventDefault();
    if (lock.current || !valid || inspectingPhoto) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      let attachment = photo?.attachment || null;
      if (photo?.file) {
        if (!attachment) {
          const pendingUpload =
            attachmentUpload.current?.file === photo.file ? attachmentUpload.current.promise : null;
          attachment = (pendingUpload ? await pendingUpload : null) ||
            (await uploadReceiptAttachment(photo.file, {
              receiptId: requestId.current,
            }));
          attachmentKey.current = attachment.key;
          const uploaded = attachment;
          setPhoto((current) =>
            current ? { ...current, attachment: uploaded, uploadState: 'saved' } : current,
          );
        }
        // A replacement can reuse a previously finalized filename.
        if (attachmentCleanup.current) await attachmentCleanup.current;
        const uploadedKey = attachment.key;
        attachment = await finalizeReceiptAttachment(uploadedKey, {
          receiptId: requestId.current,
          merchantName: core.merchantName,
          amount: core.amount,
          receiptDate: core.receiptDate,
        });
        attachmentKey.current = attachment.key;
        setPhoto((current) =>
          current ? { ...current, attachment, uploadState: 'saved' } : current,
        );
        if (uploadedKey !== attachment.key) deleteReceiptAttachment(uploadedKey).catch(() => {});
      }
      const receipt = await repo.create(
        requestId.current,
        core,
        extras,
        'manual',
        0,
        'none',
        attachment,
        inputSource,
      );
      if (!receipt)
        throw new Error('저장 결과를 확인할 수 없습니다. 입력내용을 유지한 채 다시 시도해주세요.');
      setSaved(receipt);
      attachmentRequest.current++;
      ocrRequest.current?.abort();
      attachmentKey.current = null;
      attachmentCleanup.current = null;
      attachmentUpload.current = null;
      setPhoto(null);
      setScreen('success');
    } catch (err) {
      setError(inputError(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const step = screen === 'manual' ? 0 : screen === 'confirm' ? 1 : 2;
  return (
    <>
      <header className="site-header">
        <button
          className="brand brand-button"
          onClick={() => window.location.reload()}
          aria-label="Aurora Project(충남) 페이지 새로고침"
        >
          Aurora Project(충남)
        </button>
        <div className="header-actions">
          <button
            className="admin-link"
            disabled={busy}
            onClick={() => {
              if (screen === 'admin') return;
              setLogin(true);
            }}
          >
            <Icon name="shield" size={17} />
            관리자 접속
          </button>
          <button className="my-receipts-link" disabled={busy} onClick={() => navigate('history')}>
            <Icon name="receipt" size={17} />
            본인 등록 내용 확인
          </button>
        </div>
      </header>
      {!['admin', 'history'].includes(screen) && (
        <div className="project-banner">
          <strong>Aurora Project 영수증 등록</strong>
          <span>영수증을 확인하고 사용내역을 간편하게 기록하세요.</span>
        </div>
      )}
      {screen === 'admin' ? (
        <Admin
          onBack={() => {
            reset();
          }}
        />
      ) : screen === 'history' ? (
        <History onBack={reset} />
      ) : (
        <main className="registration">
          <h2 className="process-title">처리 절차</h2>
          <ol className="steps" aria-label="등록 단계">
            {['영수증 사진 촬영', '필수 입력 요청 사항', '입력 내용 확인'].map((s, i) => (
              <li
                key={s}
                className={i === step ? 'active' : i < step ? 'complete' : ''}
                aria-current={i === step ? 'step' : undefined}
              >
                <span>{i < step ? <Icon name="check" size={13} /> : i + 1}</span>
                {s}
              </li>
            ))}
          </ol>
          <ErrorBox message={error} />
          {screen === 'manual' && (
            <section className="card">
              <form onSubmit={confirm} noValidate>
                <div className="photo-step-panel">
                  <div className="section-heading">
                    <span className="section-number">1</span>
                    <div>
                      <h2>영수증 사진 촬영</h2>
                      <p>
                        <span className="photo-instruction-line">
                          선명하게, 크게 사진을 찍어주세요.
                        </span>
                        <span className="photo-instruction-line">
                          사진을 촬영하면 주요 정보가 입력됩니다.
                        </span>
                      </p>
                    </div>
                  </div>
                  <PhotoCapture
                    photo={photo}
                    onChange={handlePhoto}
                    disabled={busy}
                    ocrMessage={ocrMessage}
                  />
                </div>
                <CoreFields value={core} onChange={updateCore} simple />
                <div className="section-heading section-heading-required">
                  <span className="section-number">2</span>
                  <div>
                    <h2>필수 입력 요청 사항</h2>
                  </div>
                </div>
                <ExtraFields value={extras} onChange={updateExtras} />
                <ErrorBox message={error} />
                <div className="confirmation-action-panel">
                  <div className="section-heading section-heading-required">
                    <span className="section-number">3</span>
                    <div>
                      <h2>입력 내용 확인</h2>
                    </div>
                  </div>
                  <button
                    className="button primary full"
                    disabled={busy || inspectingPhoto || photo?.uploadState === 'uploading'}
                  >
                    <Icon name="receipt" size={19} />
                    입력 내용 확인 버튼
                  </button>
                </div>
              </form>
            </section>
          )}
          {screen === 'confirm' && (
            <section className="card compact">
              <h2>등록 내용을 확인해주세요.</h2>
              <PhotoCapture
                photo={photo}
                onChange={handlePhoto}
                disabled={busy}
                ocrMessage={ocrMessage}
              />
              <Summary
                core={{ ...core, amount: core.amount ? Number(core.amount) : null }}
                extras={extras}
              />
              <div className="notice">정보가 맞으면 등록을 진행해주세요.</div>
              <form onSubmit={register}>
                <ErrorBox message={error} />
                <button
                  className="button primary full"
                  disabled={!valid || busy || inspectingPhoto || photo?.uploadState === 'uploading'}
                >
                  {busy ? '등록 중...' : '등록하기'}
                </button>
                <button
                  type="button"
                  className="button secondary full"
                  disabled={busy}
                  onClick={() => setScreen('manual')}
                >
                  수정
                </button>
              </form>
            </section>
          )}
          {screen === 'success' && (
            <section className="card success-card">
              <div className="success-icon">
                <Icon name="check" size={38} />
              </div>
              <h2>영수증이 등록되었습니다.</h2>
              <p>입력한 사용내역이 저장되었습니다.</p>
              {saved.duplicateAttachmentOf || saved.suspectedDuplicate ? (
                <div className="notice warning duplicate-attachment-message">
                  중복 내용 의심, 확인 요망
                </div>
              ) : (
                <Badge status={saved.status} inputSource={saved.inputSource} showInputSource />
              )}
              <p className="receipt-id">
                등록번호: {saved.attachmentName || makeReceiptFileName(saved)}
              </p>
              <button className="button primary" onClick={reset}>
                새 영수증 등록
              </button>
              <button
                className="button secondary"
                onClick={() => {
                  reset();
                  setScreen('history');
                }}
              >
                본인 등록 내용 조회
              </button>
            </section>
          )}
        </main>
      )}
      <footer>
        <span className="vision-label">Vision :</span>
        <span className="vision-copy">
          <span>투명한 신뢰와 끊임없는 혁신으로</span>
          <span>더 안전하고 행복한 삶의 미래를 완성합니다.</span>
        </span>
      </footer>
      {login && (
        <Login
          onClose={() => setLogin(false)}
          onSuccess={() => {
            setLogin(false);
            reset();
            setScreen('admin');
          }}
        />
      )}
      {deleteDraft && (
        <Modal title="화면 이동" onClose={() => setDeleteDraft(false)}>
          <p>이동하면 입력 중인 내용이 사라집니다. 이동하시겠습니까?</p>
          <div className="modal-actions">
            <button className="button secondary" onClick={() => setDeleteDraft(false)}>
              취소
            </button>
            <button
              className="button primary"
              onClick={() => {
                const target = deleteDraft;
                reset();
                setScreen(target);
                setDeleteDraft(false);
              }}
            >
              이동
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
function Login({ onClose, onSuccess }) {
  const [gate, setGate] = useState(undefined),
    [password, setPassword] = useState(''),
    [repeat, setRepeat] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    repo
      .gate()
      .then((v) => active && setGate(v))
      .catch((e) => active && setError(inputError(e)));
    return () => {
      active = false;
    };
  }, []);
  async function submit(e) {
    e.preventDefault();
    if (lock.current || gate === undefined) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (gate === null) {
        if (password !== repeat) throw new Error('비밀번호 확인이 일치하지 않습니다.');
        await repo.setupGate(await makeGate(password));
      } else if (!(await verifyGate(password, gate)))
        throw new Error('관리자 비밀번호가 올바르지 않습니다.');
      onSuccess();
    } catch (e) {
      setError(inputError(e));
      if (gate === null)
        repo
          .gate()
          .then(setGate)
          .catch(() => {});
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal title="관리자 접속" onClose={() => !busy && onClose()}>
      <p className="admin-gate-note">
        화면 잠금용 비밀번호이며 Firestore 데이터 접근 권한은 제한하지 않습니다.
      </p>
      {gate === undefined && !error && <p role="status">설정 확인 중...</p>}
      {gate === null && (
        <p className="muted">
          첫 관리자 접속입니다. 사용할 공용 비밀번호를 설정해주세요. 다른 기기에서도 이 비밀번호로
          화면을 열 수 있습니다.
        </p>
      )}
      <form onSubmit={submit}>
        <Field label="관리자 비밀번호">
          <input
            aria-label="관리자 비밀번호"
            type="password"
            autoComplete={gate === null ? 'new-password' : 'current-password'}
            required
            minLength={gate === null ? 12 : 1}
            maxLength={128}
            disabled={gate === undefined || busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {gate === null && (
          <Field label="비밀번호 확인">
            <input
              aria-label="비밀번호 확인"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={128}
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
            />
          </Field>
        )}
        <ErrorBox message={error} />
        <button className="button primary full" disabled={busy || gate === undefined || !password}>
          {busy ? '확인 중...' : gate === null ? '비밀번호 설정 / 관리자 접속' : '확인'}
        </button>
      </form>
    </Modal>
  );
}
function Detail({ r, onViewReceipt, employeeView = false }) {
  const employeeFields = [
    ['receiptDate', '사용일자', [r.receiptDate, r.receiptTime].filter(Boolean).join(' ') || '—'],
    ['merchantName', '업체명', display(r, 'merchantName') || '—'],
    ['amount', '사용금액', money(r.amount)],
    ['approvalNumber', '승인번호', display(r, 'approvalNumber') || '—'],
    ['employeeName', '사용자', display(r, 'employeeName') || '—'],
    ['attendeeCount', '참석 인원수', display(r, 'attendeeCount') || '—'],
    ['purpose', '사용 목적', display(r, 'purpose') || '—'],
    ['location', '사용 장소', display(r, 'location') || '—'],
    ['createdAt', '등록일시', display(r, 'createdAt') || '—'],
  ];
  return (
    <>
      <dl className={`detail-grid ${employeeView ? 'employee-detail-grid' : ''}`}>
        {(employeeView
          ? employeeFields
          : Object.keys(LABELS)
              .filter((k) => k !== 'receiptTime')
              .map((k) => [
                k,
                LABELS[k],
                k === 'receiptDate'
                  ? [r.receiptDate, r.receiptTime].filter(Boolean).join(' ') || '—'
                  : display(r, k) || '—',
              ])
        ).map(([key, label, value]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {!employeeView && <p className="file-label">등록번호: {r.receiptId}</p>}
      <section className="detail-attachment">
        <h3>{employeeView ? '첨부 사진' : '영수증 사진'}</h3>
        <ReceiptThumbnail receipt={r} onClick={onViewReceipt} variant="detail" />
      </section>
      {!employeeView && (
        <div className="notice">직접 입력한 내용은 원본 영수증과 대조해주세요.</div>
      )}
      {!employeeView && r.suspectedDuplicate && (
        <p className="duplicate-note">중복 의심: 동일 사용처·일자·금액의 내역을 확인해주세요.</p>
      )}
    </>
  );
}
function History({ onBack }) {
  const [name, setName] = useState(''),
    [id, setId] = useState(''),
    [rows, setRows] = useState([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [expanded, setExpanded] = useState(null),
    [viewingImage, setViewingImage] = useState(null),
    [searched, setSearched] = useState(false);
  async function search(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setRows(await repo.byEmployee(name, id));
      setSearched(true);
    } catch (e) {
      setError(inputError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="registration">
      <div className="page-intro">
        <span className="eyebrow">직원 화면</span>
        <h1>본인 등록 내용 조회</h1>
        <p>
          이름으로 등록 내역을 조회하고, 항목을 누르면 상세 정보와 영수증 사진을 볼 수 있습니다.
        </p>
        <p className="page-intro-note">동명이인은 사번으로 구분할 수 있습니다.</p>
      </div>
      <section className="card history-card">
        <form onSubmit={search}>
          <label className="field">
            <span>사용자 이름</span>
            <input
              aria-label="조회할 사용자 이름"
              value={name}
              required
              maxLength={160}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field">
            <span>사번 (선택)</span>
            <input
              aria-label="조회할 사번"
              value={id}
              maxLength={40}
              onChange={(e) => setId(e.target.value)}
            />
          </label>
          <button className="button primary full" disabled={busy}>
            {busy ? '조회 중...' : '조회 버튼'}
          </button>
        </form>
        <ErrorBox message={error} />
        {searched && rows.length === 0 && (
          <div className="empty-state">해당 등록내역이 없습니다.</div>
        )}
        {rows.length > 0 && (
          <div className="history-list" aria-label="본인 영수증 등록 목록">
            <div className="history-list-header" aria-hidden="true">
              <span>사용일자 · 업체명 · 사용자</span>
              <span>사용금액</span>
              <span>사진</span>
              <span>처리상태</span>
            </div>
            {rows.map((r) => (
              <article className="history-row" key={r.receiptId}>
                <div className="history-row-line">
                  <button
                    className="history-open"
                    aria-expanded={expanded === r.receiptId}
                    onClick={() => setExpanded(expanded === r.receiptId ? null : r.receiptId)}
                  >
                    <span className="history-primary">
                      <small>{r.receiptDate || '날짜 확인필요'}</small>
                      <strong>{r.merchantName || '관리팀 확인 요청'}</strong>
                      <span className="history-meta">
                        {r.employeeName || '사용자 확인필요'}
                        {r.approvalNumber ? ` · 승인번호 ${r.approvalNumber}` : ''}
                      </span>
                    </span>
                  </button>
                  <strong className="history-amount">{money(r.amount)}</strong>
                  <ReceiptThumbnail receipt={r} onClick={setViewingImage} variant="list" />
                  <span className="history-status">
                    <Badge status={r.status} inputSource={r.inputSource} showInputSource />
                  </span>
                </div>
                {expanded === r.receiptId && (
                  <div className="history-detail">
                    <Detail r={r} onViewReceipt={setViewingImage} employeeView />
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
        <button
          className="button secondary full history-return-button"
          disabled={busy}
          onClick={onBack}
        >
          홈 화면으로 이동
        </button>
      </section>
      {viewingImage && (
        <ReceiptImageViewer receipt={viewingImage} onClose={() => setViewingImage(null)} />
      )}
    </main>
  );
}
function ReceiptImageViewer({ receipt, onClose }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const closeOnEscape = (event) => event.key === 'Escape' && onClose();
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
  return (
    <div
      className="receipt-image-viewer"
      role="dialog"
      aria-modal="true"
      aria-label="영수증 첨부 사진 확대 보기"
      onClick={onClose}
    >
      <button
        className="receipt-image-close"
        type="button"
        onClick={onClose}
        aria-label="사진 닫기"
      >
        ×
      </button>
      {receipt.attachmentKey && !failed ? (
        <img
          src={receiptAttachmentUrl(receipt.attachmentKey)}
          alt={`${receipt.merchantName || '영수증'} 첨부 사진`}
          onClick={onClose}
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="receipt-image-unavailable" onClick={onClose}>
          첨부파일을 불러올 수 없습니다.
          <small>화면을 누르면 상세 내역으로 돌아갑니다.</small>
        </div>
      )}
    </div>
  );
}
function ReceiptThumbnail({ receipt, onClick, variant }) {
  const [failed, setFailed] = useState(false);
  const hasImage = Boolean(receipt.attachmentKey) && !failed;
  return (
    <button
      className={`receipt-thumbnail ${variant === 'list' ? 'history-thumb-button' : 'detail-attachment-preview'}`}
      type="button"
      disabled={!receipt.attachmentKey}
      onClick={() => onClick?.(receipt)}
      aria-label={
        receipt.attachmentKey
          ? `${receipt.merchantName || '영수증'} 사진 크게 보기`
          : '첨부 사진 없음'
      }
    >
      {hasImage ? (
        <img
          src={receiptAttachmentUrl(receipt.attachmentKey)}
          alt=""
          loading={variant === 'list' ? 'lazy' : undefined}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="receipt-thumbnail-placeholder">
          <Icon name="receipt" size={variant === 'list' ? 18 : 28} />
          <small>{variant === 'list' ? '사진 없음' : '사진 미첨부'}</small>
        </span>
      )}
      {variant === 'detail' && (
        <span>{receipt.attachmentKey ? '썸네일을 눌러 크게 보기' : '영수증 사진 자리'}</span>
      )}
    </button>
  );
}
function Admin({ onBack }) {
  const empty = { start: '', end: '', employee: '', employeeId: '', merchant: '', status: '' };
  const [filters, setFilters] = useState(empty),
    [applied, setApplied] = useState(empty),
    [all, setAll] = useState([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [expanded, setExpanded] = useState(null),
    [editing, setEditing] = useState(null),
    [action, setAction] = useState(null),
    [deleteChecked, setDeleteChecked] = useState(false),
    [attachment, setAttachment] = useState(null),
    [selectedIds, setSelectedIds] = useState([]),
    [selectedPhotoIds, setSelectedPhotoIds] = useState([]),
    [easReceipt, setEasReceipt] = useState(null),
    [downloadingPhotos, setDownloadingPhotos] = useState(false);
  const [sort, setSort] = useState(null);
  const lock = useRef(false);
  const rows = sortAdminReceipts(filterReceipts(all, applied), sort);
  const selectedPhotoCount = rows.filter(
    (r) => selectedPhotoIds.includes(r.receiptId) && r.imageStored && r.attachmentKey,
  ).length;
  async function load() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      setAll(await repo.list());
      setSelectedIds([]);
      setSelectedPhotoIds([]);
    } catch (e) {
      setError(inputError(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    load();
  }, []);
  async function mutate(fn) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await fn();
      if (result?.deletedIds) {
        setAll((list) => list.filter((r) => !result.deletedIds.includes(r.receiptId)));
        setSelectedIds([]);
        setSelectedPhotoIds([]);
      } else if (result)
        setAll((list) => list.map((r) => (r.receiptId === result.receiptId ? result : r)));
      else if (action?.kind === 'delete') {
        setAll((list) => list.filter((r) => r.receiptId !== action.r.receiptId));
        setSelectedIds((ids) => ids.filter((id) => id !== action.r.receiptId));
        setSelectedPhotoIds((ids) => ids.filter((id) => id !== action.r.receiptId));
      }
      setAction(null);
      setEditing(null);
      setDeleteChecked(false);
    } catch (e) {
      if (e.deletedIds?.length) {
        setAll((list) => list.filter((r) => !e.deletedIds.includes(r.receiptId)));
        setSelectedIds((ids) => ids.filter((id) => !e.deletedIds.includes(id)));
        setSelectedPhotoIds((ids) => ids.filter((id) => !e.deletedIds.includes(id)));
      }
      setError(inputError(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function removeReceipt(r) {
    await repo.remove(r.receiptId, r.version);
    if (r.attachmentKey) await deleteReceiptAttachment(r.attachmentKey).catch(() => {});
    return null;
  }
  async function removeSelectedReceipts(receipts) {
    const deletedIds = [];
    try {
      for (const r of receipts) {
        await repo.remove(r.receiptId, r.version);
        deletedIds.push(r.receiptId);
        if (r.attachmentKey) await deleteReceiptAttachment(r.attachmentKey).catch(() => {});
      }
      return { deletedIds };
    } catch (e) {
      e.deletedIds = deletedIds;
      throw e;
    }
  }
  async function downloadSelectedPhotos() {
    const selected = all.filter(
      (r) => selectedPhotoIds.includes(r.receiptId) && r.imageStored && r.attachmentKey,
    );
    if (downloadingPhotos) return;
    if (!selected.length) {
      setError('선택한 등록내역에 저장된 사진이 없습니다.');
      return;
    }
    if (selected.length > 100) {
      setError('사진은 한 번에 100장까지 저장할 수 있습니다. 검색 조건을 나눠서 다시 선택해주세요.');
      return;
    }
    setDownloadingPhotos(true);
    setError('');
    try {
      const files = new Array(selected.length);
      const failures = [];
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, selected.length) }, async () => {
          while (cursor < selected.length) {
            const index = cursor++;
            const receipt = selected[index];
            try {
              const response = await fetch(receiptAttachmentUrl(receipt.attachmentKey));
              if (!response.ok) throw new Error(`${receipt.attachmentName || receipt.merchantName}: 사진을 불러오지 못했습니다.`);
              files[index] = {
                name: String(receipt.attachmentName || makeReceiptFileName(receipt))
                  .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
                  .slice(0, 180),
                bytes: new Uint8Array(await response.arrayBuffer()),
              };
            } catch (error) {
              failures.push(error.message || '사진을 불러오지 못했습니다.');
            }
          }
        }),
      );
      const available = files.filter(Boolean);
      if (!available.length) throw new Error('다운로드할 수 있는 사진이 없습니다. 첨부 저장 상태를 확인해주세요.');
      const uniqueNames = new Map();
      for (const file of available) {
        const count = uniqueNames.get(file.name) || 0;
        uniqueNames.set(file.name, count + 1);
        if (count) {
          const dot = file.name.lastIndexOf('.');
          file.name = `${dot > 0 ? file.name.slice(0, dot) : file.name}_${count + 1}${dot > 0 ? file.name.slice(dot) : ''}`;
        }
      }
      const blob = makeZip(available);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `영수증_사진_${applied.start || '전체'}_${applied.end || '전체'}.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      if (failures.length)
        setError(`${available.length}장 저장 완료. ${failures.length}장은 사진을 불러오지 못해 제외했습니다.`);
    } catch (error) {
      setError(error.message || '사진 파일을 묶는 중 오류가 발생했습니다.');
    } finally {
      setDownloadingPhotos(false);
    }
  }
  function download() {
    const blob = new Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }),
      url = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = url;
    a.download = `영수증등록내역_${applied.start || '전체'}_${applied.end || '전체'}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return (
    <main className="admin-main">
      <div className="admin-title">
        <div>
          <span className="eyebrow">MANAGEMENT · 관리자 화면</span>
          <h1>영수증 관리</h1>
          <p>등록내역을 확인하고 수정·삭제·처리상태를 관리하세요.</p>
        </div>
        <button className="button secondary" disabled={busy} onClick={onBack}>
          홈 화면으로 이동
        </button>
      </div>
      <div className="stats">
        <div>
          <span>검색 결과</span>
          <strong>
            {rows.length}
            <small>건</small>
          </strong>
        </div>
        <div>
          <span>확인필요</span>
          <strong>
            {rows.filter((r) => ['manual_review', 'team_review'].includes(r.status)).length}
            <small>건</small>
          </strong>
        </div>
        <div>
          <span>미처리</span>
          <strong>
            {rows.filter((r) => r.voucherStatus === 'X').length}
            <small>건</small>
          </strong>
        </div>
        <div>
          <span>처리완료</span>
          <strong>
            {rows.filter((r) => r.voucherStatus === 'O').length}
            <small>건</small>
          </strong>
        </div>
      </div>
      <section className="card filters">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (filters.start && filters.end && filters.start > filters.end) {
              setError('시작일은 종료일보다 늦을 수 없습니다.');
              return;
            }
            setError('');
            setApplied({ ...filters });
            setSelectedIds([]);
            setSelectedPhotoIds([]);
          }}
        >
          <div className="filter-grid">
            {[
              ['start', '시작일'],
              ['end', '종료일'],
              ['employee', '사용자 검색'],
              ['merchant', '사용처 검색'],
            ].map(([k, l]) => (
              <label className="field" key={k}>
                <span>{l}</span>
                <input
                  aria-label={l}
                  type={['start', 'end'].includes(k) ? 'date' : 'text'}
                  value={filters[k]}
                  maxLength={160}
                  onChange={(e) => setFilters({ ...filters, [k]: e.target.value })}
                />
              </label>
            ))}
            <label className="field">
              <span>상태 필터</span>
              <select
                aria-label="상태 필터"
                value={filters.status}
                onChange={(e) => setFilters({ ...filters, status: e.target.value })}
              >
                <option value="">전체</option>
                {Object.entries(STATUSES).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <button className="button primary" disabled={busy}>
              검색
            </button>
          </div>
        </form>
        <p className="muted filter-note">
          검색은 불러온 전체 내역에 적용됩니다. 새 등록내역은 새로고침으로 확인하세요.
        </p>
      </section>
      <ErrorBox message={error} />
      <section className="card list-card">
        <div className="list-heading">
          <h2>
            등록내역 <span>{rows.length}건</span>
          </h2>
          <div className="list-tools">
            <button
              className="button secondary small"
              disabled={busy || downloadingPhotos || selectedPhotoCount === 0}
              onClick={downloadSelectedPhotos}
            >
              <Icon name="download" size={16} />
              {downloadingPhotos ? '사진 묶는 중...' : `선택 사진 다운로드${selectedPhotoCount ? ` (${selectedPhotoCount})` : ''}`}
            </button>
            <button
              className="button danger-outline small"
              disabled={busy || selectedIds.length === 0}
              onClick={() => {
                const selected = all.filter((r) => selectedIds.includes(r.receiptId));
                setDeleteChecked(false);
                setAction({ kind: 'bulkDelete', receipts: selected });
              }}
            >
              선택 삭제{selectedIds.length ? ` (${selectedIds.length})` : ''}
            </button>
            <button className="button secondary small" disabled={busy} onClick={load}>
              새로고침
            </button>
            <button className="button secondary small" disabled={busy} onClick={download}>
              <Icon name="download" size={17} />
              CSV 다운로드
            </button>
          </div>
        </div>
        {busy && (
          <p className="loading" role="status">
            처리 중...
          </p>
        )}
        <div className="mobile-sort-controls" role="group" aria-label="등록내역 정렬">
          {ADMIN_SORT_COLUMNS.map((column) => (
            <AdminSortButton key={column[0]} column={column} sort={sort} onSort={setSort} />
          ))}
        </div>
        <div className="receipt-table" role="table" aria-label="등록 영수증">
          <div className="table-head" role="row">
            <div className="table-head-open">
              {ADMIN_SORT_COLUMNS.slice(0, 5).map((column) => (
                <AdminSortHeader key={column[0]} column={column} sort={sort} onSort={setSort} />
              ))}
            </div>
            <span role="columnheader" className="photo-column-head">
              <input
                aria-label="현재 목록 사진 전체 선택"
                type="checkbox"
                checked={
                  rows.length > 0 && rows.every((r) => selectedPhotoIds.includes(r.receiptId))
                }
                disabled={busy || downloadingPhotos || rows.length === 0}
                onChange={(e) =>
                  setSelectedPhotoIds(e.target.checked ? rows.map((r) => r.receiptId) : [])
                }
              />
              사진 전체
            </span>
            <div className="input-status-head">
              <AdminSortHeader column={ADMIN_SORT_COLUMNS[5]} sort={sort} onSort={setSort} />
            </div>
            <AdminSortHeader column={ADMIN_SORT_COLUMNS[6]} sort={sort} onSort={setSort} />
            <span role="columnheader" className="delete-column-head">
              <input
                aria-label="현재 목록 전체 선택"
                type="checkbox"
                checked={rows.length > 0 && rows.every((r) => selectedIds.includes(r.receiptId))}
                disabled={busy || rows.length === 0}
                onChange={(e) =>
                  setSelectedIds(e.target.checked ? rows.map((r) => r.receiptId) : [])
                }
              />
              삭제 전체
            </span>
          </div>
          {rows.length === 0 && !busy && (
            <div className="empty-state">
              <Icon name="receipt" size={36} />
              <h3>등록내역이 없습니다.</h3>
              <p>검색 조건을 변경하거나 새 영수증을 등록해주세요.</p>
            </div>
          )}
          {rows.map((r) => (
            <React.Fragment key={r.receiptId}>
              <div role="row" className={`table-row ${expanded === r.receiptId ? 'selected' : ''}`}>
                <button
                  className="row-open"
                  aria-label={`${r.employeeName} ${r.merchantName || '확인 요청'} 상세내역`}
                  aria-expanded={expanded === r.receiptId}
                  onClick={() => setExpanded(expanded === r.receiptId ? null : r.receiptId)}
                >
                  <span>{r.receiptDate || '확인필요'}</span>
                  <span>{r.employeeName}</span>
                  <strong>{r.merchantName || '확인 요청'}</strong>
                  <span className="row-amount">{money(r.amount)}</span>
                  <span className="row-approval">{display(r, 'approvalNumber')}</span>
                </button>
                <div className="photo-cell">
                  <input
                    aria-label={`${r.merchantName || '영수증'} 사진 저장 선택`}
                    type="checkbox"
                    checked={selectedPhotoIds.includes(r.receiptId)}
                    disabled={busy || downloadingPhotos}
                    onChange={(e) =>
                      setSelectedPhotoIds((ids) =>
                        e.target.checked
                          ? [...new Set([...ids, r.receiptId])]
                          : ids.filter((id) => id !== r.receiptId),
                      )
                    }
                  />
                  {r.imageStored && r.attachmentKey ? (
                    <button
                      className="attachment-link"
                      type="button"
                      onClick={() => setAttachment(r)}
                    >
                      첨부 보기
                    </button>
                  ) : (
                    <small className="no-image">
                      <Icon name="receipt" size={14} />
                      사진 없음
                    </small>
                  )}
                </div>
                <div className="admin-status-cell">
                  <Badge
                    status={r.status}
                    inputSource={r.inputSource}
                    showInputSource
                  />
                  {r.suspectedDuplicate && <small className="duplicate-note">중복 의심</small>}
                </div>
                <div className="voucher-cell">
                  <span className="voucher-label">전표 처리</span>
                  <select
                    className="voucher-select"
                    aria-label={`${r.merchantName || '영수증'} 전표 처리`}
                    value={r.voucherStatus || ''}
                    disabled={busy}
                    onChange={(e) =>
                      mutate(() =>
                        repo.voucherStatus(r.receiptId, r.version, e.target.value),
                      )
                    }
                  >
                    <option value="">선택</option>
                    <option value="O">O</option>
                    <option value="X">X</option>
                  </select>
                </div>
                <div className="delete-cell">
                  <input
                    aria-label={`${r.merchantName || '영수증'} 삭제 선택`}
                    type="checkbox"
                    checked={selectedIds.includes(r.receiptId)}
                    disabled={busy}
                    onChange={(e) =>
                      setSelectedIds((ids) =>
                        e.target.checked
                          ? [...new Set([...ids, r.receiptId])]
                          : ids.filter((id) => id !== r.receiptId),
                      )
                    }
                  />
                  <button
                    className="row-delete-button"
                    type="button"
                    aria-label={`${r.merchantName || '영수증'} 삭제`}
                    disabled={busy}
                    onClick={() => {
                      setDeleteChecked(false);
                      setAction({ kind: 'delete', r });
                    }}
                  >
                    삭제
                  </button>
                </div>
                <div className="row-extra-details" aria-label="추가 사용내역">
                  <div>
                    <span>참석 인원수</span>
                    <strong>{r.attendeeCount ? `${r.attendeeCount}명` : '—'}</strong>
                  </div>
                  <div>
                    <span>구체적인 사용 목적</span>
                    <strong>{display(r, 'purpose') || '—'}</strong>
                  </div>
                  <div>
                    <span>사용장소</span>
                    <strong>{display(r, 'location') || '—'}</strong>
                  </div>
                </div>
              </div>
              {expanded === r.receiptId && (
                <div className="expanded-detail static-detail">
                  <div>
                    <h3>상세내역</h3>
                    <Detail r={r} onViewReceipt={setAttachment} />
                    <div className="status-actions">
                      <span>처리상태 변경</span>
                      <button
                        className="button secondary small"
                        disabled={busy}
                        onClick={() => setEasReceipt(r)}
                      >
                        전자전표 연결
                      </button>
                      {['manual_review', 'team_review', 'completed'].includes(r.status) && (
                        <button
                          className="button secondary small"
                          disabled={busy}
                          onClick={() =>
                            mutate(() => repo.status(r.receiptId, r.version, 'pending'))
                          }
                        >
                          {r.status === 'completed' ? '미처리로 변경' : '내용 확인 / 미처리로 변경'}
                        </button>
                      )}
                      {r.status === 'pending' && (
                        <button
                          className="button primary small"
                          disabled={busy}
                          onClick={() => {
                            setError('');
                            setAction({ kind: 'complete', r });
                          }}
                        >
                          처리완료로 변경
                        </button>
                      )}
                      <button
                        className="button secondary small"
                        disabled={busy}
                        onClick={() => {
                          setError('');
                          setEditing({ r, ...toForm(r) });
                        }}
                      >
                        수정
                      </button>
                      <button
                        className="button danger-outline small"
                        disabled={busy}
                        onClick={() => {
                          setError('');
                          setDeleteChecked(false);
                          setAction({ kind: 'delete', r });
                        }}
                      >
                        삭제
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </React.Fragment>
          ))}
        </div>
      </section>
      {easReceipt && <EasConnection receipt={easReceipt} onClose={() => setEasReceipt(null)} />}
      {attachment && (
        <Modal title="영수증 첨부 사진" wide onClose={() => setAttachment(null)}>
          <img
            className="modal-image"
            src={receiptAttachmentUrl(attachment.attachmentKey)}
            alt={`${attachment.merchantName} 영수증`}
          />
          <a
            className="button secondary full"
            href={receiptAttachmentUrl(attachment.attachmentKey)}
            download={attachment.attachmentName || undefined}
          >
            원본 사진 다운로드
          </a>
        </Modal>
      )}
      {editing && (
        <Modal title="영수증 수정" wide onClose={() => !busy && setEditing(null)}>
          <p className="muted">
            등록번호와 최초 등록일시는 유지됩니다. 날짜·금액·승인번호 수정 시 중복을 다시
            검사합니다.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              mutate(() =>
                repo.edit(editing.r.receiptId, editing.r.version, editing.core, editing.extras),
              );
            }}
          >
            <fieldset disabled={busy}>
              <CoreFields
                value={editing.core}
                onChange={(core) => setEditing({ ...editing, core })}
                team={editing.r.registrationMethod === 'team'}
              />
              <ExtraFields
                value={editing.extras}
                onChange={(extras) => setEditing({ ...editing, extras })}
                includeMemo
              />
              <ErrorBox message={error} />
              <div className="modal-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => setEditing(null)}
                >
                  취소
                </button>
                <button className="button primary" disabled={busy}>
                  {busy ? '저장 중...' : '수정 저장'}
                </button>
              </div>
            </fieldset>
          </form>
        </Modal>
      )}
      {action && (
        <Modal
          title={['delete', 'bulkDelete'].includes(action.kind) ? '영수증 삭제' : '처리완료 변경'}
          onClose={() => !busy && setAction(null)}
        >
          <p>
            {action.kind === 'bulkDelete'
              ? `${action.receipts.length}건의 선택한 등록내역을 삭제하시겠습니까? 삭제한 내용은 복구할 수 없습니다.`
              : action.kind === 'delete'
                ? '이 등록내역을 삭제하시겠습니까? 삭제한 내용은 복구할 수 없습니다.'
              : '이 영수증을 처리완료로 변경하시겠습니까?'}
          </p>
          {action.kind === 'bulkDelete' ? (
            <div className="mini-summary">
              <strong>{action.receipts.map((r) => r.merchantName || '확인 요청').slice(0, 3).join(', ')}</strong>
              <span>{action.receipts.length > 3 ? `외 ${action.receipts.length - 3}건` : '선택 내역'}</span>
            </div>
          ) : (
            <div className="mini-summary">
              <strong>{action.r.merchantName || '관리팀 확인 요청'}</strong>
              <span>
                {action.r.receiptDate || '확인불가'} · {money(action.r.amount)}
              </span>
            </div>
          )}
          {['delete', 'bulkDelete'].includes(action.kind) && (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={deleteChecked}
                onChange={(e) => setDeleteChecked(e.target.checked)}
              />
              {action.kind === 'bulkDelete'
                ? '선택한 등록내역을 모두 삭제할 것을 확인했습니다.'
                : '위 등록내역을 삭제할 것을 확인했습니다.'}
            </label>
          )}
          <ErrorBox message={error} />
          <div className="modal-actions">
            <button className="button secondary" disabled={busy} onClick={() => setAction(null)}>
              취소
            </button>
            <button
              className={`button ${action.kind === 'delete' ? 'danger' : 'primary'}`}
              disabled={busy || (['delete', 'bulkDelete'].includes(action.kind) && !deleteChecked)}
              onClick={() =>
                mutate(() =>
                  action.kind === 'delete'
                    ? removeReceipt(action.r)
                    : action.kind === 'bulkDelete'
                      ? removeSelectedReceipts(action.receipts)
                      : repo.status(action.r.receiptId, action.r.version, 'completed'),
                )
              }
            >
              {busy
                ? '처리 중...'
                : ['delete', 'bulkDelete'].includes(action.kind)
                  ? action.kind === 'bulkDelete'
                    ? '선택 삭제 확인'
                    : '삭제 확인'
                  : '확인'}
            </button>
          </div>
        </Modal>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')).render(<App />);
