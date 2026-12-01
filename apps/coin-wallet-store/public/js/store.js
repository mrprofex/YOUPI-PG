// --- STATE MANAGEMENT ---
let currentAmount = 1.00;
const photos = [
  {
    url: '/assets/gateway_pc_checkout.png?v=2',
    title: 'Desktop 2-Column Checkout',
    desc: 'Desktop checkout interface preview.'
  },
  {
    url: '/assets/gateway_mobile_checkout.png?v=2',
    title: 'Mobile Instant Sheet & UPI Intent',
    desc: 'Mobile checkout interface preview.'
  },
  {
    url: '/assets/gateway_merchant_operations.png?v=2',
    title: 'Merchant Operations',
    desc: 'Merchant operations interface preview.'
  },
  {
    url: '/assets/gateway_developer_dark_hub.png?v=2',
    title: 'Developer Hub',
    desc: 'Developer hub interface preview.'
  },
  {
    url: '/assets/gateway_whitelabel_customizer.png?v=2',
    title: 'Branding Preview',
    desc: 'Branding customizer interface preview.'
  }
];
let currentPhotoIndex = 0;

// --- GALLERY CONTROLLER ---
function switchGalleryPhoto(index, url, title, desc) {
  currentPhotoIndex = index;
  const mainImg = document.getElementById('mainGalleryImg');
  const badgeText = document.getElementById('galleryBadgeText');

  if (mainImg) {
    mainImg.style.opacity = '0.3';
    mainImg.src = url;
    mainImg.alt = desc;
    setTimeout(() => { mainImg.style.opacity = '1'; }, 100);
  }
  if (badgeText) badgeText.textContent = title;

  // Update thumbnails active state
  document.querySelectorAll('.thumb-card').forEach((el, i) => {
    const active = i === index;
    el.classList.toggle('active', active);
    el.setAttribute('aria-pressed', String(active));
  });
}

function openLightbox() {
  const modal = document.getElementById('lightboxModal');
  const img = document.getElementById('lightboxImg');
  if (modal && img) {
    img.src = photos[currentPhotoIndex].url;
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
  }
}

function closeLightbox() {
  const modal = document.getElementById('lightboxModal');
  if (!modal) return;
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
}

// --- AMOUNT MODIFIER & BUY BOX ---
function selectAmount(amt, chipEl) {
  currentAmount = Number(amt);
  updateAmountUI();

  document.querySelectorAll('.chip-btn').forEach(b => {
    b.classList.remove('active');
    b.setAttribute('aria-pressed', 'false');
  });
  if (chipEl) {
    chipEl.classList.add('active');
    chipEl.setAttribute('aria-pressed', 'true');
  }
  const customInput = document.getElementById('customAmountInput');
  if (customInput) customInput.value = currentAmount.toFixed(2);
}

function handleCustomAmountInput(val) {
  const num = parseFloat(val);
  if (!isNaN(num) && num >= 1) {
    currentAmount = num;
    updateAmountUI();
  }
  // Unset active chips if not exact match
  document.querySelectorAll('.chip-btn').forEach(b => {
    const chipVal = parseFloat(b.innerText.replace(/[^0-9.]/g, ''));
    const active = chipVal === currentAmount;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

function updateAmountUI() {
  const formatted = '₹' + currentAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dispEl = document.getElementById('displayPrice');
  const btnDisp = document.getElementById('btnAmountDisplay');
  if (dispEl) dispEl.textContent = formatted;
  if (btnDisp) btnDisp.textContent = formatted;
}

// --- PURCHASE INITIATION (Using the Existing Checkout SDK) ---
async function startGatewayPurchase() {
  const btn = document.getElementById('btnInitiateCheckout');
  const oldHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span>Preparing demo checkout…</span>';

  try {
    const orderId = `COIN-ORD-${Date.now()}`;
    btn.setAttribute('data-amount', currentAmount.toFixed(2));
    btn.setAttribute('data-order-id', orderId);

    // 1. Create order on store backend via YoupiPaymentClient
    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        price: currentAmount,
        productName: 'UPI Flow demo wallet top-up',
        coins: Math.round(currentAmount)
      })
    });

    const data = await res.json();
    if (!res.ok || !data.checkoutUrl) {
      alert(data.error || 'Failed to initiate checkout session.');
      btn.disabled = false;
      btn.innerHTML = oldHtml;
      return;
    }

    // 2. Launch the existing checkout UI; browser callbacks do not grant wallet credits.
    window.Youpi.pay({
      checkoutUrl: data.checkoutUrl,
      order_id: data.orderId,
      amount: currentAmount,
      currency: 'INR',
      name: 'UPI Flow Demo Wallet',
      description: 'Local demo wallet top-up',
      successUrl: `/order-success?order_id=${encodeURIComponent(data.orderId)}&amount=${encodeURIComponent(currentAmount)}`,
      failedUrl: `/order-failed?order_id=${encodeURIComponent(data.orderId)}`,
      suspiciousUrl: `/order-suspicious?order_id=${encodeURIComponent(data.orderId)}`,
      expiredUrl: `/order-expired?order_id=${encodeURIComponent(data.orderId)}`,
      cancelledUrl: `/order-cancelled?order_id=${encodeURIComponent(data.orderId)}`,
      handler: function(paymentResponse) {
        btn.disabled = false;
        btn.innerHTML = oldHtml;
        showCelebrationModal(data.orderId, paymentResponse.paymentId || data.paymentId, currentAmount);
      },
      onClose: function() {
        btn.disabled = false;
        btn.innerHTML = oldHtml;
      }
    });
  } catch (err) {
    alert('Could not start the demo checkout. Please check that the local payment services are running.');
    btn.disabled = false;
    btn.innerHTML = oldHtml;
    console.error('[UPI Flow Demo] Checkout initialization failed:', err);
  }
}

// --- OFFICIAL BROWSER PAYMENT EVENT LISTENERS ---
window.addEventListener('youpi:payment:success', function(e) {
  console.log('[UPI Flow Demo] Checkout success event received; server reconciliation is still required.', e.detail);
  const res = e.detail;
  fetch('/api/verify-payment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId: res.order_id,
      amount: res.amount_received || currentAmount,
      coins: Math.round(res.amount_received || currentAmount),
      paymentId: res.utr || res.order_id
    })
  }).then(r => r.json()).then(d => {
    if (d.coins !== undefined) {
      const el = document.getElementById('topWalletBalance');
      const heroEl = document.getElementById('heroWalletBalance');
      if (el) el.textContent = d.coins;
      if (heroEl) heroEl.textContent = d.coins;
    }
  }).catch(err => {
    console.error('[UPI Flow Demo] Unable to refresh wallet status:', err);
  });
});

window.addEventListener('youpi:payment:failed', function(e) {
  console.warn('[UPI Flow Demo] Payment failed event', e.detail);
});

window.addEventListener('youpi:payment:suspicious', function(e) {
  console.warn('[UPI Flow Demo] Payment suspicious event', e.detail);
});

window.addEventListener('youpi:payment:expired', function(e) {
  console.warn('[UPI Flow Demo] Payment expired event', e.detail);
});

window.addEventListener('youpi:payment:cancelled', function(e) {
  console.log('[UPI Flow Demo] Payment cancelled event', e.detail);
});

function showCelebrationModal(orderId, paymentId, amount) {
  const modal = document.getElementById('celebrationModal');
  const elOrder = document.getElementById('receiptOrderId');
  const elPayment = document.getElementById('receiptPaymentId');
  const elAmount = document.getElementById('receiptAmountPaid');

  if (elOrder) elOrder.textContent = orderId || 'UPI-FLOW-DEMO';
  if (elPayment) elPayment.textContent = paymentId || 'Pending';
  if (elAmount) elAmount.textContent = '₹' + Number(amount).toFixed(2);
  if (modal) {
    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
  }
}

function closeCelebrationModal() {
  const modal = document.getElementById('celebrationModal');
  if (!modal) return;
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
}

// Keydown ESC to close modals
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeLightbox();
    closeCelebrationModal();
  }
});

// Initialize UI on load
document.addEventListener('DOMContentLoaded', () => {
  updateAmountUI();
  const balance = document.getElementById('topWalletBalance');
  const heroBalance = document.getElementById('heroWalletBalance');
  if (balance && heroBalance) heroBalance.textContent = balance.textContent;
});
if (document.readyState === 'interactive' || document.readyState === 'complete') {
  updateAmountUI();
}
