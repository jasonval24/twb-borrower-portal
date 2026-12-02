'use strict';

(function () {
  const form = document.getElementById('ach-form');
  if (!form) return;

  const status = document.getElementById('ach-status');
  const button = document.getElementById('ach-button');
  const given = document.getElementById('ach-given-name');
  const family = document.getElementById('ach-family-name');
  const custom = document.getElementById('pay-custom');
  const monthly = Number(form.dataset.monthly);
  const lateFees = Number(form.dataset.lateFees || 0);
  const minimum = Number(form.dataset.minimum);
  const balance = Number(form.dataset.balance);
  const nextPayment = Number(form.dataset.next);

  function money(value) {
    return (Math.round(Number(value) * 100) / 100).toFixed(2);
  }

  function selectedChoice() {
    const picked = form.querySelector('input[name="choice"]:checked');
    return picked ? picked.value : 'monthly';
  }

  function selectedAmount() {
    const choice = selectedChoice();
    if (choice === 'balance') return money(balance);
    if (choice === 'other') return custom && custom.value ? money(custom.value) : '';
    return money(nextPayment);
  }

  function validateAmount() {
    const choice = selectedChoice();
    const amount = selectedAmount();
    form.dataset.amount = amount;
    if (choice !== 'other') return '';
    const cents = Math.round(Number(amount) * 100);
    const monthlyCents = Math.round(monthly * 100);
    const lateCents = Math.round(lateFees * 100);
    const baseCents = cents - lateCents;
    if (!amount || cents <= 0) {
      return 'Enter a payment amount.';
    }
    if (cents > Math.round(balance * 100)) {
      return 'That amount is more than the current balance due.';
    }
    if (cents < Math.round(minimum * 100)) {
      return 'The smallest payment is $' + money(minimum) + ', the monthly payment plus late fees.';
    }
    if (!monthlyCents || baseCents <= 0 || baseCents % monthlyCents !== 0) {
      return lateCents > 0
        ? 'Enter one or more payments of $' + money(monthly) + ' plus the $' + money(lateFees) + ' late fees.'
        : 'Enter a multiple of $' + money(monthly) + '. Partial payments are not accepted.';
    }
    return '';
  }

  function refreshButton() {
    const amount = selectedAmount();
    if (button && amount) button.textContent = 'Pay $' + amount + ' from bank account';
  }

  form.addEventListener('change', function () {
    refreshButton();
    setStatus(selectedChoice() === 'other' ? validateAmount() : '');
  });
  if (custom) {
    custom.addEventListener('input', function () {
      const other = form.querySelector('input[value="other"]');
      if (other) other.checked = true;
      refreshButton();
    });
  }
  refreshButton();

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
            choice: selectedChoice(),
            customAmount: custom ? custom.value : '',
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
    const amountError = validateAmount();
    if (amountError) {
      setStatus(amountError);
      return;
    }
    form.dataset.amount = selectedAmount();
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
