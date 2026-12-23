/*
 * Strekoza VPN - manual setup page controller. Plain script, ES2017 max.
 * Needs ../shared/{core,icons,drone,backdrop}.js, ../assets/site.js and
 * x25519.js, qr.js, wgconf.js from this folder.
 *
 * Flow: keypair in the browser -> POST ../api/v1/enroll with the public key
 * -> AmneziaWG config text -> QR code, .conf download, copy. Nothing is shown
 * unless the answer passes WgConf.validateEnrollment, including its "awg"
 * obfuscation profile: a config without it could never connect. The keypair and the
 * server's answer are kept in sessionStorage only, so a reload shows the same
 * config instead of taking another address; the private key is never sent.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var Site = Strekoza.Site;
  var X25519 = Strekoza.X25519;
  var WgConf = Strekoza.WgConf;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var STORE_KEY = 'strekoza.setup.v1';
  var QR_BORDER = 4;
  var QR_MAX_M_VERSION = 20;     // above this the symbol is drawn at level L to keep modules large
  var QR_NOTE = 'Наведите камеру из приложения AmneziaWG. Обычный WireGuard этот код не примет.';
  var QR_TOO_LONG = 'Конфигурация не помещается в QR-код. Скачайте файл .conf и импортируйте его в AmneziaWG.';
  var DEVICE_NAMES = { ios: 'iPhone', macos: 'Mac', android: 'Android', windows: 'Windows', other: 'Роутер' };
  var HEADER_SAFE = /^[\x21-\x7e]{1,256}$/;   // what may travel in X-Enroll-Key
  var OPENED_AS_FILE = global.location.protocol === 'file:';

  function byId(id) {
    return doc.getElementById(id);
  }

  var el = {
    form: byId('form'),
    name: byId('device-name'),
    inviteField: byId('invite-field'),
    invite: byId('invite'),
    inviteError: byId('invite-error'),
    formError: byId('form-error'),
    formErrorTitle: byId('form-error-title'),
    formErrorText: byId('form-error-text'),
    create: byId('create'),
    createLabel: byId('create-label'),
    status: byId('status'),
    result: byId('result'),
    qr: byId('qr'),
    qrNote: byId('qr-note'),
    outServer: byId('out-server'),
    outEndpoint: byId('out-endpoint'),
    outAddress: byId('out-address'),
    outDevice: byId('out-device'),
    download: byId('download'),
    copy: byId('copy'),
    configText: byId('config-text'),
    reset: byId('reset'),
    asideServer: byId('aside-server'),
    flight: byId('flight')
  };
  var deviceInputs = Array.prototype.slice.call(el.form.querySelectorAll('input[name="device"]'));
  var traceSteps = Array.prototype.slice.call(doc.querySelectorAll('[data-trace]'));
  var guides = Array.prototype.slice.call(doc.querySelectorAll('[data-guide]'));

  var fragmentKey = Site.inviteKey(global.location.hash);
  var identity = null;      // { privateKey, publicKey } in base64
  var configText = '';
  var blobUrl = null;
  var busy = false;
  var holdTimer = null;

  /* ---- Scene: drone and backdrop follow the flow ------------------------------ */

  var backdrop = Strekoza.Backdrop.create(byId('backdrop'), { mood: 'calm', focus: { x: 0.74, y: 0.3 } });
  var drone = Strekoza.Drone.create(el.flight, { size: 96 });
  var scene = 'idle';

  function applyScene() {
    var width = el.flight.clientWidth;
    var centre = { x: width / 2, y: el.flight.clientHeight * 0.46 };
    drone.setSize(Math.round(width * 0.62));
    if (scene === 'working') {
      backdrop.setMood('active');
      drone.set({ lights: 'alternate', trail: 1, cone: 0, wobble: 0 });
      drone.ring(centre, { radius: width * 0.16, squash: 0.45, tilt: -0.2, period: 1.5 });
    } else if (scene === 'error') {
      backdrop.setMood('alert');
      drone.set({ lights: 'alarm', trail: 0, cone: 0, wobble: 0 });
      drone.hover(centre, { radius: 4 });
    } else {
      backdrop.setMood('calm');
      drone.set({ lights: scene === 'done' ? 'steady' : 'blink', trail: 0, cone: scene === 'done' ? 0.95 : 0.6, wobble: 0 });
      drone.hover(centre, { radius: width * 0.06 });
    }
  }

  function setScene(next) {
    scene = next;
    applyScene();
  }

  /* ---- Session storage --------------------------------------------------------- */

  function readStore() {
    try {
      var saved = JSON.parse(global.sessionStorage.getItem(STORE_KEY));
      return saved && typeof saved === 'object' ? saved : null;
    } catch (error) {
      return null;
    }
  }

  function writeStore(value) {
    try {
      if (value) {
        global.sessionStorage.setItem(STORE_KEY, JSON.stringify(value));
      } else {
        global.sessionStorage.removeItem(STORE_KEY);
      }
    } catch (error) {
      // Storage is unavailable (private mode): the page still works until reload.
    }
  }

  /* ---- Form helpers ------------------------------------------------------------ */

  function selectedDevice() {
    var checked = deviceInputs.filter(function (input) { return input.checked; })[0];
    return checked ? checked.value : 'other';
  }

  function selectDevice(value) {
    deviceInputs.forEach(function (input) {
      input.checked = input.value === value;
    });
    el.name.placeholder = DEVICE_NAMES[value];
  }

  function setTrace(active) {
    var reached = true;
    traceSteps.forEach(function (step) {
      var isActive = step.getAttribute('data-trace') === active;
      if (isActive) {
        reached = false;
      }
      step.classList.toggle('is-active', isActive);
      step.classList.toggle('is-done', active === 'all' || (active !== null && reached));
    });
  }

  function setBusy(next) {
    busy = next;
    el.create.classList.toggle('is-loading', next);
    el.create.setAttribute('aria-busy', next ? 'true' : 'false');
    el.create.disabled = next || holdTimer !== null || OPENED_AS_FILE;
    [el.name, el.invite].concat(deviceInputs).forEach(function (input) {
      input.disabled = next;
    });
  }

  function showFormError(title, text) {
    el.formErrorTitle.textContent = title;
    el.formErrorText.textContent = text;
    el.formError.hidden = false;
  }

  function clearErrors() {
    el.formError.hidden = true;
    el.inviteField.classList.remove('is-invalid');
    el.invite.removeAttribute('aria-invalid');
  }

  function showInviteError(text) {
    el.inviteField.hidden = false;
    el.inviteField.classList.add('is-invalid');
    el.invite.setAttribute('aria-invalid', 'true');
    el.inviteError.textContent = text;
    el.invite.focus();
  }

  // After 429: the button counts down instead of inviting another refused request.
  function holdSubmit(seconds) {
    var left = Math.min(Math.max(1, seconds), 3600);
    global.clearInterval(holdTimer);
    function tick() {
      if (left <= 0) {
        global.clearInterval(holdTimer);
        holdTimer = null;
        el.createLabel.textContent = 'Создать конфигурацию';
        el.create.disabled = busy;
        return;
      }
      el.createLabel.textContent = 'Повторить через ' + left + ' с';
      left--;
    }
    holdTimer = global.setInterval(tick, 1000);
    el.create.disabled = true;
    tick();
  }

  /* ---- Errors ------------------------------------------------------------------ */

  // Every code of POST /api/v1/enroll, plus transport and local failures.
  var ERRORS = {
    network: ['Сервер не ответил', 'Проверьте интернет и попробуйте ещё раз.'],
    bad_request: ['Сервер не принял запрос', 'Обновите страницу и попробуйте ещё раз.'],
    invalid_public_key: ['Сервер отклонил ключ', 'Нажмите кнопку ещё раз — страница создаст новый.'],
    rate_limited: ['Слишком много запросов', 'Сервер просит подождать. Кнопка включится сама.'],
    pool_exhausted: ['Свободных адресов нет', 'На сервере заняты все места. Напишите владельцу сервера.'],
    payload_too_large: ['Запрос слишком большой', 'Сократите название устройства и попробуйте ещё раз.'],
    internal: ['Ошибка на сервере', 'Попробуйте через минуту. Ключ сохранён, новый адрес не займётся.'],
    invalid_response: ['Сервер прислал некорректные данные', 'Конфигурация не создана. Сообщите владельцу сервера.'],
    awg_missing: ['Сервер не прислал параметры маскировки', 'Конфигурация не создана: без них подключение не заработает. Сообщите владельцу — серверу нужно обновление.'],
    update_required: ['Нужна новая версия страницы', 'Сервер прислал параметры маскировки, которых эта страница не знает. Обновите страницу; если не поможет, напишите владельцу сервера.'],
    bad_response: ['Непонятный ответ', 'Похоже, по этому адресу нет сервера Стрекозы или он обновляется.'],
    no_random: ['Браузер не может создать ключ', 'В нём нет безопасного генератора случайных чисел. Обновите браузер.'],
    opened_as_file: ['Страница открыта как файл', 'Без сервера адрес не получить. Откройте её по адресу сервера Стрекозы.']
  };

  function showError(error) {
    var code = error && error.code;
    setScene('error');
    setTrace(null);
    el.status.textContent = '';
    if (code === 'enroll_key_required') {
      showInviteError('Серверу нужен код приглашения. Введите его и нажмите кнопку ещё раз.');
      return;
    }
    if (code === 'enroll_key_invalid') {
      showInviteError('Код приглашения не подошёл. Проверьте его или попросите новую ссылку.');
      return;
    }
    if (code === 'invalid_public_key') {
      identity = null;
      writeStore(null);
    }
    if (code === 'rate_limited') {
      holdSubmit(error.retryAfter || 30);
    }
    var entry = ERRORS.hasOwnProperty(code) ? ERRORS[code] : ERRORS.bad_response;
    showFormError(entry[0], entry[1]);
  }

  function localError(code) {
    var error = new Error(code);
    error.code = code;
    return error;
  }

  /* ---- Result ------------------------------------------------------------------ */

  // Level M for ordinary configs. A long one (I1..I5, a long host name) is drawn
  // at level L, which needs fewer modules; null when even that does not fit.
  function encodeQr(text) {
    try {
      var medium = Strekoza.QR.encode(text, { ecc: 'M' });
      if (medium.version <= QR_MAX_M_VERSION) {
        return medium;
      }
    } catch (error) {
      // too long for level M
    }
    try {
      return Strekoza.QR.encode(text, { ecc: 'L' });
    } catch (error) {
      return null;
    }
  }

  // On a low-density screen a module is only about 3 px wide. Scaled to a
  // fraction (3.13 px) some modules come out a pixel wider than others, which
  // decoders handle badly, so the code is snapped to whole device pixels there.
  // Dense screens keep the fluid size: more pixels matter more than evenness.
  function fitQr() {
    var svg = el.qr.firstChild;
    if (!svg || el.result.hidden) {
      return;
    }
    var side = svg.viewBox.baseVal.width;
    var box = global.getComputedStyle(el.qr);
    var room = el.qr.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight);
    var ratio = global.devicePixelRatio || 1;
    var perModule = room * ratio / side;
    svg.style.width = perModule >= 2 && perModule < 4 ? (Math.floor(perModule) * side / ratio) + 'px' : '';
  }

  function drawQr(text) {
    var qr = encodeQr(text);
    el.qr.textContent = '';
    el.qr.hidden = !qr;
    el.qrNote.textContent = qr ? QR_NOTE : QR_TOO_LONG;
    if (!qr) {
      return;
    }
    var side = qr.size + QR_BORDER * 2;
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + side + ' ' + side);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('aria-hidden', 'true');
    var background = doc.createElementNS(SVG_NS, 'rect');
    background.setAttribute('width', side);
    background.setAttribute('height', side);
    background.setAttribute('fill', '#fff');
    var modules = doc.createElementNS(SVG_NS, 'path');
    modules.setAttribute('d', Strekoza.QR.toPath(qr, QR_BORDER));
    modules.setAttribute('fill', '#000');
    svg.appendChild(background);
    svg.appendChild(modules);
    el.qr.appendChild(svg);
  }

  // view: { enrollment (validated), device, deviceName }
  function showResult(view, moveFocus) {
    var enrollment = view.enrollment;
    configText = WgConf.build(identity.privateKey, enrollment);
    drawQr(configText);

    var host = enrollment.endpoint.replace(/:\d+$/, '');
    el.outServer.textContent = [enrollment.serverName || host, enrollment.serverLocation].filter(Boolean).join(' · ');
    el.outEndpoint.textContent = enrollment.endpoint;
    el.outAddress.textContent = [enrollment.address, enrollment.address6].filter(Boolean).join(', ');
    el.outDevice.textContent = view.deviceName;
    el.configText.textContent = configText;

    if (blobUrl) {
      global.URL.revokeObjectURL(blobUrl);
    }
    // octet-stream: browsers keep the .conf name instead of appending .txt
    blobUrl = global.URL.createObjectURL(new global.Blob([configText], { type: 'application/octet-stream' }));
    el.download.href = blobUrl;

    guides.forEach(function (guide) {
      guide.classList.toggle('is-current', guide.getAttribute('data-guide') === view.device);
    });

    el.form.hidden = true;
    el.result.hidden = false;
    fitQr();
    setTrace('all');
    setScene('done');
    if (moveFocus) {
      el.result.focus();
      el.result.scrollIntoView({ block: 'start', behavior: Strekoza.Motion.reduced ? 'auto' : 'smooth' });
    }
  }

  function resetAll() {
    writeStore(null);
    identity = null;
    configText = '';
    if (blobUrl) {
      global.URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
    el.download.setAttribute('href', '#result');
    el.qr.textContent = '';
    el.configText.textContent = '';
    el.name.value = '';
    el.result.hidden = true;
    el.form.hidden = false;
    el.status.textContent = '';
    clearErrors();
    setTrace(null);
    setScene('idle');
    el.name.focus();
  }

  /* ---- Enrollment -------------------------------------------------------------- */

  function ensureIdentity() {
    if (identity) {
      return Promise.resolve(identity);
    }
    return X25519.generateKeyPair().then(function (pair) {
      identity = { privateKey: X25519.toBase64(pair.privateKey), publicKey: X25519.toBase64(pair.publicKey) };
      // Saved before the request: if the answer gets lost, a retry reuses this
      // key and the server hands out the same address again.
      writeStore({ identity: identity });
      return identity;
    }, function () {
      throw localError('no_random');
    });
  }

  function submit() {
    if (busy || holdTimer !== null) {
      return;
    }
    clearErrors();
    if (OPENED_AS_FILE) {
      showError(localError('opened_as_file'));
      return;
    }
    var typedKey = el.invite.value.trim();
    var enrollKey = el.inviteField.hidden ? fragmentKey : (typedKey || null);
    if (!el.inviteField.hidden && !typedKey) {
      showInviteError('Введите код приглашения.');
      return;
    }
    if (enrollKey && !HEADER_SAFE.test(enrollKey)) {
      showInviteError('В коде бывают только латинские буквы, цифры и знаки, без пробелов.');
      return;
    }

    var device = selectedDevice();
    var deviceName = el.name.value.trim().slice(0, 64) || DEVICE_NAMES[device];
    setBusy(true);
    setScene('working');
    setTrace('key');
    el.status.textContent = 'Создаю ключ…';

    ensureIdentity().then(function (keys) {
      setTrace('enroll');
      el.status.textContent = 'Получаю адрес у сервера…';
      var headers = { 'Content-Type': 'application/json' };
      if (enrollKey) {
        headers['X-Enroll-Key'] = enrollKey;
      }
      return Site.api('../api/v1/enroll', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ publicKey: keys.publicKey, deviceName: deviceName, platform: device })
      });
    }).then(function (response) {
      var enrollment;
      try {
        enrollment = WgConf.validateEnrollment(response);
      } catch (error) {
        // 'awg_missing' and 'update_required' have their own wording
        throw localError(ERRORS.hasOwnProperty(error.message) ? error.message : 'invalid_response');
      }
      // The raw answer is stored and validated again when it is read back.
      writeStore({ identity: identity, response: response, device: device, deviceName: deviceName });
      setBusy(false);
      el.status.textContent = '';
      showResult({ enrollment: enrollment, device: device, deviceName: deviceName }, true);
    }).catch(function (error) {
      setBusy(false);
      showError(error);
    });
  }

  /* ---- Boot -------------------------------------------------------------------- */

  el.form.addEventListener('submit', function (event) {
    event.preventDefault();
    submit();
  });

  deviceInputs.forEach(function (input) {
    input.addEventListener('change', function () {
      el.name.placeholder = DEVICE_NAMES[selectedDevice()];
    });
  });

  el.invite.addEventListener('input', function () {
    el.inviteField.classList.remove('is-invalid');
    el.invite.removeAttribute('aria-invalid');
  });

  el.copy.addEventListener('click', function () {
    Site.copyText(configText).then(function () {
      Strekoza.toast('Конфигурация скопирована.');
    }, function () {
      Strekoza.toast('Не удалось скопировать. Откройте текст и выделите его вручную.', { tone: 'error' });
    });
  });

  el.reset.addEventListener('click', resetAll);

  global.addEventListener('resize', applyScene);
  global.addEventListener('resize', fitQr);
  Strekoza.Motion.onChange(applyScene);

  (function boot() {
    var platform = Site.detectPlatform();
    selectDevice({ ios: 'ios', macos: 'macos', android: 'android', windows: 'windows', linux: 'other' }[platform] || 'ios');
    applyScene();

    var saved = readStore();
    var savedKeys = saved && saved.identity;
    if (savedKeys && typeof savedKeys.privateKey === 'string' && typeof savedKeys.publicKey === 'string') {
      identity = { privateKey: savedKeys.privateKey, publicKey: savedKeys.publicKey };
      if (saved.response) {
        try {
          showResult({
            enrollment: WgConf.validateEnrollment(saved.response),
            device: DEVICE_NAMES.hasOwnProperty(saved.device) ? saved.device : 'other',
            deviceName: typeof saved.deviceName === 'string' ? saved.deviceName.slice(0, 64) : ''
          }, false);
        } catch (error) {
          // The saved answer is not usable (for example, made before the server
          // switched to AmneziaWG). The key stays: enrolling again with it
          // returns the same address instead of taking a new one.
          writeStore({ identity: identity });
        }
      }
    }

    if (OPENED_AS_FILE) {
      el.create.disabled = true;
      showFormError(ERRORS.opened_as_file[0], ERRORS.opened_as_file[1]);
      return;
    }
    Site.api('../api/v1/info').then(function (info) {
      var name = typeof info.name === 'string' ? info.name.trim().slice(0, 60) : '';
      var location = typeof info.location === 'string' ? info.location.trim().slice(0, 60) : '';
      if (name) {
        el.asideServer.textContent = 'Сервер: ' + [name, location].filter(Boolean).join(', ') + '.';
      }
      if (info.enrollKeyRequired === true && !fragmentKey) {
        el.inviteField.hidden = false;
      }
    }, function () {
      // Not fatal here: the enroll request reports what is wrong when it is made.
    });
  })();
})(window);
