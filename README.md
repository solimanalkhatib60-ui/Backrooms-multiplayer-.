# Backrooms 3D Co-op Horror (Render + Tablet Edition)

## طريقة النشر على Render (مجاني)
1. أنشئ مستودعاً جديداً على **GitHub** وارفع بداخله جميع ملفات هذا المجلد (`server.js`, `package.json`, `render.yaml`, `public/index.html`).
2. افتح [render.com](https://render.com) وسجّل الدخول بحساب GitHub.
3. اضغط **New +** ثم **Web Service** واختر مستودعك.
4. تأكد من الإعدادات:
   - **Environment:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Plan:** `Free`
5. اضغط **Create Web Service** وانتظر دقيقة واحدة حتى يظهر الرابط العام مثل:
   `https://backrooms-3d-coop.onrender.com`
6. شارك هذا الرابط مع أصدقائك (حتى 4 لاعبين في الغرفة): شخص واحد يضغط **إنشاء بارتي** ويعطي الكود لبقية الأصدقاء ليضغطوا **انضمام**.

## التشغيل والاختبار محلياً
```bash
npm install
npm start
```
ثم افتح `http://localhost:3000` في متصفحين مختلفين أو على جهازين في نفس الشبكة لاختبار الاتصال الجماعي.
