const fs = require("fs");
const path = require("path");

const CATALOG_PATH = path.join(__dirname, "..", "content", "certifications.json");

// Каталог сторонних (вендорских) сертификаций — справочник для раздела
// «Требования»: какие известные сертификации покрывают ту же тему. К
// сертификатам, которые выдаёт сама платформа, отношения не имеет
// (см. lib/issuedCertificates.js). Меняется правкой content/certifications.json.
const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const vendors = raw.vendors;
const vendorBySlug = new Map(vendors.map((v) => [v.slug, v]));
const certifications = raw.certifications.map((c) => ({
  ...c,
  vendorTitle: vendorBySlug.get(c.vendor).title,
}));
const certificationById = new Map(certifications.map((c) => [c.id, c]));

function publicCertification(c) {
  const vendor = vendorBySlug.get(c.vendor);
  return {
    id: c.id,
    vendor: c.vendor,
    vendorTitle: vendor.title,
    name: c.name,
    level: c.level,
    topics: c.topics,
    verify: vendor.verify,
  };
}

module.exports = { vendors, vendorBySlug, certifications, certificationById, publicCertification };
