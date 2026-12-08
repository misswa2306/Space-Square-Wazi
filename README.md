# Zkr Mobile Kutz — réservation

Site responsive de réservation pour un barbier à domicile. L’application utilise Express, Cloudflare Turnstile, Resend et Neon PostgreSQL. Ses icônes sont des SVG à traits fins (1,5), sans emoji ni pictogramme Unicode.

## Développement local

Prérequis : Node.js 22 ou plus récent.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Avant le déploiement, `npm run build` vérifie la syntaxe du serveur et du code navigateur. L’application étant servie directement par Node.js, elle ne nécessite pas de compilation ni de bundle.

Sans `DATABASE_URL`, le serveur local utilise des fichiers JSON dans `data/`. Avec `DATABASE_URL`, il utilise Neon comme en production. Turnstile et Resend sont facultatifs ; en production, Neon doit être configuré.

## Préparer Neon et Vercel

1. Créez une base de données Neon et copiez sa chaîne de connexion PostgreSQL depuis **Connect**. Utilisez l’URL avec pooler proposée par Neon pour l’application serverless.
2. Dans Neon **SQL Editor**, exécutez le contenu du fichier [`db/schema.sql`](./db/schema.sql). Cela crée les tables des réservations et des limites anti-abus. Si les tables existent déjà, réexécutez le script : il ajoute aussi les colonnes du courriel client et des instructions sans toucher aux réservations existantes.
3. Dans Vercel, ouvrez le projet, puis **Settings → Environment Variables**. Ajoutez les variables ci-dessous pour l’environnement **Production** :

| Variable | Valeur |
| --- | --- |
| `DATABASE_URL` | Chaîne de connexion Neon |
| `RATE_LIMIT_HASH_SECRET` | Secret aléatoire privé d’au moins 32 caractères |
| `BUSINESS_NAME` | `Zkr Mobile Kutz` |
| `RESEND_API_KEY` | Clé API Resend |
| `BARBER_EMAIL` | Adresse qui reçoit les nouvelles réservations |
| `RESEND_FROM_EMAIL` | Expéditeur vérifié Resend (facultatif, voir ci-dessous) |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Clé publique du widget Cloudflare Turnstile |
| `TURNSTILE_SECRET_KEY` | Clé secrète Turnstile |
| `TURNSTILE_ALLOWED_HOSTNAME` | Domaine autorisé du site, sans `https://` |

Turnstile est facultatif : sans `TURNSTILE_SECRET_KEY`, le widget est masqué et l’API ignore la vérification, tout en conservant la limitation de débit et les validations serveur. Dès que la clé secrète est ajoutée, la vérification est requise automatiquement ; configurez alors aussi la clé publique `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.

Les courriels sont envoyés via Resend après l’enregistrement de la réservation. Sans `RESEND_API_KEY`, la réservation reste confirmée sur le site et aucun courriel n’est envoyé. Le courriel du client est facultatif ; `BARBER_EMAIL` reçoit les détails de chaque réservation. Si `RESEND_FROM_EMAIL` est absent, l’expéditeur par défaut est `Zkr Mobile Kutz <onboarding@resend.dev>` ; pour la production, configurez de préférence un expéditeur associé à un domaine vérifié dans Resend.

Vous pouvez générer un secret de limitation depuis PowerShell avec :

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Ne collez jamais le secret Turnstile, la chaîne Neon ou la clé Resend dans le code ou dans le chat. Ajoutez-les directement aux variables d’environnement Vercel. Seule la clé publique Turnstile est transmise au navigateur.

4. Vérifiez que le dépôt GitHub est relié au projet Vercel et que `main` est la branche de production, puis lancez **Redeploy** depuis Vercel ou poussez un nouveau commit. Les réservations exigent Neon en production ; Turnstile et Resend sont facultatifs.

Les variables peuvent aussi être copiées dans `.env` pour le développement local. Redémarrez le serveur après les avoir modifiées. Ne publiez jamais ce fichier.

## Fonctionnement en production

- Vercel sert les fichiers de `public/` depuis son CDN et exécute Express pour l’API.
- Neon conserve les réservations et les compteurs entre les instances serverless. L’application n’écrit pas les données de production sur le disque éphémère de Vercel.
- Les créneaux sont calculés selon le fuseau horaire de Montréal. Les créneaux occupés et les chevauchements sont revérifiés dans une transaction PostgreSQL verrouillée par date, évitant les réservations simultanées du même créneau.
- Si `TURNSTILE_SECRET_KEY` est configurée, Turnstile est vérifié côté serveur avant l’enregistrement ; sinon, les réservations restent possibles sans widget.
- Le serveur bloque après cinq soumissions par IP en quinze minutes. Les identifiants IP des journaux anti-abus sont hachés ; les tentatives de plus de 24 heures sont supprimées lors d’une nouvelle soumission.
- Les champs de formulaire sont normalisés et validés sur le serveur ; les valeurs affichées sont insérées comme texte, pas comme HTML.
- Les en-têtes HTTP limitent le contenu chargé et interdisent l’intégration en iframe.

## Personnalisation avant lancement

Remplacez les photos Unsplash, les liens sociaux, les horaires, la zone de déplacement et les mentions légales de démonstration dans `public/`. Le nom de marque est « Zkr Mobile Kutz », et la zone affichée est Montréal, Rive-Sud et Rive-Nord. Renseignez aussi `BUSINESS_NAME=Zkr Mobile Kutz` dans Vercel. Le champ d’adresse est prêt pour une intégration Google Places, mais aucune clé Google n’est utilisée actuellement.

Après publication, testez une réservation sur le domaine de production et vérifiez les journaux Vercel ainsi que la ligne créée dans Neon. Vérifiez l’envoi des courriels dans le tableau de bord Resend.
