# Tarmac

**Tarmac** คือ GitHub Progress Dashboard แบบ Zero-Build Static PWA ที่ออกแบบมาเพื่อใช้งานบน **มือถือ (iPhone/Android)** และ **iPad** เป็นหลัก สำหรับติดตามคิวงานข้ามทุกรีโปเวลาติดคอขวดเรทลิมิต

## ฟีเจอร์หลัก

* **คิวหลัก (Next Up)**: ปักหมุด PR, Issue หรือ Spec ที่พร้อมระบายออกเป็นคิวแรก และกดคัดลอกคิวเป็น Markdown ได้ในปุ่มเดียว
* **PR Queue**: แยกให้ชัด 2 แกนบนทุกการ์ด — **สถานะรีวิว** (`ยังไม่รีวิว` / `รีวิวแล้ว` / `ต้องแก้` พร้อมปุ่มติ๊กรีวิวเองสำหรับงานทำคนเดียวหรือ PR จาก AI) และ **ความพร้อม Merge** (`พร้อม Merge` / `CI พัง` / `ชน Conflict` / `Draft`) รวมถึงสั่ง Merge ได้จากหน้าแอป
* **Open Issues**: รวม Issue ที่เปิดอยู่ทุกรีโป พร้อมจับคู่ให้อัตโนมัติว่ามี PR ตัวไหนทำหรืออ้างอิงอยู่แล้วบ้าง (รวมถึงการอ้างอิงข้ามรีโป)
* **Pending Specs**: สแกนหาไฟล์สเปคค้าง (`SPEC*.md`, `PLAN*.md`, `ROADMAP*.md`, `HANDOFF*.md`, `specs/*.md`, และเลือกเปิดสแกน `docs/*.md` ได้) พร้อมไฮไลต์รีโปที่มีแค่ไฟล์สเปคยังไม่มีโค้ดหลัก และกดพรีวิวเนื้อหา Markdown ได้ทันที
* **Personal Notes + Gist Sync**: แปะโน้ตส่วนตัวและติดป้าย (`รอเรทลิมิต`, `รอเทสต์`, `ต้องแก้`, `ด่วน`, `พักไว้ก่อน`) ลงบนแต่ละ PR/Issue/Spec หรือสร้างโน้ตอิสระ แล้วซิงก์ข้ามมือถือ/ไอแพด/คอมผ่าน **Private GitHub Gist** อัตโนมัติ

---

## วิธีเปิดใช้งาน (2 นาที)

### 1. เปิด GitHub Pages
1. ไปที่ **Settings → Pages** ของรีโปนี้
2. ตรง **Build and deployment → Source** เลือก **Deploy from a branch**
3. เลือก Branch `main` โฟลเดอร์ `/ (root)` แล้วกด **Save**
4. รอประมาณ 1 นาที เปิดใช้งานได้ที่ `https://inathael-58.github.io/tarmac/`

### 2. สร้าง GitHub Token (PAT)
1. ไปที่ [GitHub → New Classic Token](https://github.com/settings/tokens/new?description=Tarmac%20Dashboard&scopes=repo,gist)
2. ติ๊กสิทธิ์ 2 ช่อง:
   * `repo` — อ่าน PR, Issues, ไฟล์สเปค (ทั้งรีโป Public และ Private) และสั่ง Merge PR
   * `gist` — สร้างและซิงก์ไฟล์โน้ตส่วนตัว (`tarmac-state.json`) ใน Secret Gist ข้ามเครื่อง
3. นำ Token ไปวางในหน้าแรกของ Tarmac (Token เก็บไว้เฉพาะใน `localStorage` บนเครื่องของคุณ ไม่มีการส่งไปเซิร์ฟเวอร์อื่น)

### 3. ติดตั้งเป็นแอปบน iPhone / iPad
* เปิดลิงก์ด้วย **Safari** → แตะปุ่ม **Share** → เลือก **Add to Home Screen (เพิ่มไปยังหน้าจอโฮม)**
