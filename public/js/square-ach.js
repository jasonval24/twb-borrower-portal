'use strict';

(function () {
  const form = document.getElementById('ach-form');
  if (!form) return;

  const status = document.getElementById('ach-status');
  const button = document.getElementById('ach-button');
  const given = document.getElementById('ach-given-name');
  const family = document.getElementById('ach-family-name');

  function setStatus(message) {
    if (status) status.textContent = message || '';
  }

  function setBusy(busy) {
    if (button) button.disabled = busy;
    form.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  if (!window.Square || typeof window.Square.payments !== 'function') {
    setStatus('Bank payment could not be loaded. Refresh the page.');
    setBusy(true);
    return;
  }

  let ach;
  let payments;
  try {
    payments = window.Square.payments(form.dataset.applicationId, form.dataset.locationId);
  } catch (_err) {
    setStatus('Bank payment could not be loaded. Open this page over HTTPS and refresh.');
    setBusy(true);
    return;
  }
  payments
    .ach()
    .then(function (achPayment) {
      ach = achPayment;
      ach.addEventListener('ontokenization', function (event) {
        const detail = event.detail || {};
        const tokenResult = detail.tokenResult;
        if (detail.error || !tokenResult || tokenResult.status !== 'OK' || !tokenResult.token) {
          setStatus("We couldn't authorize that bank account. Try again.");
          setBusy(false);
          return;
        }
        const holder = String(form.dataset.accountHolderName || '');
        fetch('/api/payments/ach', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            sourceId: tokenResult.token,
            accountHolderName: holder,
            amount: form.dataset.amount,
          }),
        })
          .then(function (res) {
            return res.json().then(function (data) {
              return { ok: res.ok, data: data };
            });
          })
          .then(function (result) {
            if (!result.ok) {
              setStatus((result.data && result.data.error) || 'The bank draft could not be started.');
              setBusy(false);
              return;
            }
            window.location.assign('/pay');
          })
          .catch(function () {
            setStatus("We couldn't confirm the bank draft. Do not try again yet. Contact Texas Wealth Builders.");
            setBusy(false);
          });
      });
    })
    .catch(function () {
      setStatus('Bank payment could not be loaded. Refresh the page.');
      setBusy(true);
    });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    setStatus('');
    if (!form.reportValidity()) return;
    if (!ach) {
      setStatus('Bank payment is still loading. Wait a moment and try again.');
      return;
    }
    const first = String(given.value || '').trim();
    const last = String(family.value || '').trim();
    if (!first || !last) {
      setStatus('Enter the first and last name on the bank account.');
      return;
    }
    form.dataset.accountHolderName = first + ' ' + last;
    setBusy(true);
    setStatus('Connecting to your bank…');
    ach
      .tokenize({
        accountHolderName: form.dataset.accountHolderName,
        intent: 'CHARGE',
        amount: form.dataset.amount,
        currency: 'USD',
      })
      .catch(function () {
        setStatus("We couldn't start the bank connection. Try again.");
        setBusy(false);
      });
  });
})();
