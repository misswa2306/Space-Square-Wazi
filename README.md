# Zkr Mobile Kutz — réservation

Site responsive de réservation pour un barbier à domicile. L’application utilise Express, Cloudflare Turnstile, Twilio et Neon PostgreSQL. Ses icônes sont des SVG à traits fins (1,5), sans emoji ni pictogramme Unicode.

## Développement local

Prérequis : Node.js 22 ou plus récent.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Sans `DATABASE_URL`, le serveur local utilise des fichiers JSON dans `data/`. Avec `DATABASE_URL`, il utilise Neon comme en production. Les réservations restent désactivées tant que les clés Turnstile ne sont pas renseignées.

## Préparer Neon et Vercel

1. Créez une base de données Neon et copiez sa chaîne de connexion PostgreSQL depuis **Connect**. Utilisez l’URL avec pooler proposée par Neon pour l’application serverless.
2. Dans Neon **SQL Editor**, exécutez le contenu du fichier [`db/schema.sql`](./db/schema.sql). Cela crée les tables des réservations et des limites anti-abus.
3. Dans Vercel, ouvrez le projet, puis **Settings → Environment Variables**. Ajoutez les variables ci-dessous pour l’environnement **Production** :

| Variable | Valeur |
| --- | --- |
| `DATABASE_URL` | Chaîne de connexion Neon |
| `RATE_LIMIT_HASH_SECRET` | Secret aléatoire privé d’au moins 32 caractères |
| `BUSINESS_NAME` | `Zkr Mobile Kutz` |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Clé publique du widget Cloudflare Turnstile |
| `TURNSTILE_SECRET_KEY` | Clé secrète Turnstile |
| `TURNSTILE_ALLOWED_HOSTNAME` | Domaine autorisé du site, sans `https://` |

Turnstile est facultatif : sans `TURNSTILE_SECRET_KEY`, le widget est masqué et l’API ignore la vérification, tout en conservant la limitation de débit et les validations serveur. Dès que la clé secrète est ajoutée, la vérification est requise automatiquement ; configurez alors aussi la clé publique `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.

Vous pouvez générer un secret de limitation depuis PowerShell avec :

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Ne collez jamais le secret Turnstile, la chaîne Neon ou les identifiants Twilio dans le code ou dans le chat. Ajoutez-les directement aux variables d’environnement Vercel. Seule la clé publique Turnstile est transmise au navigateur.

4. Pour activer les SMS, ajoutez aussi `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` et `BARBER_PHONE`. Les numéros doivent être au format international, par exemple `+15145550100`. Si Twilio n’est pas encore configuré, les réservations fonctionneront sans SMS.
5. Vérifiez que le dépôt GitHub est relié au projet Vercel et que `main` est la branche de production, puis lancez **Redeploy** depuis Vercel ou poussez un nouveau commit. Les réservations ne seront ouvertes qu’après configuration de Neon et Turnstile.

Les variables peuvent aussi être copiées dans `.env` pour le développement local. Redémarrez le serveur après les avoir modifiées. Ne publiez jamais ce fichier.

## Fonctionnement en production

- Vercel sert les fichiers de `public/` depuis son CDN et exécute Express pour l’API.
- Neon conserve les réservations et les compteurs entre les instances serverless. L’application n’écrit pas les données de production sur le disque éphémère de Vercel.
- Les créneaux sont calculés selon le fuseau horaire de Montréal. Les créneaux occupés et les chevauchements sont revérifiés dans une transaction PostgreSQL verrouillée par date, évitant les réservations simultanées du même créneau.
- Turnstile est vérifié côté serveur avant l’enregistrement.
- Le serveur bloque après cinq soumissions par IP en quinze minutes et limite chaque IP et destinataire à deux SMS par heure. Les identifiants IP/téléphone des journaux anti-abus sont hachés ; les tentatives de plus de 24 heures sont supprimées lors d’une nouvelle soumission.
- Les champs de formulaire sont normalisés et validés sur le serveur ; les valeurs affichées sont insérées comme texte, pas comme HTML.
- Les en-têtes HTTP limitent le contenu chargé et interdisent l’intégration en iframe.

## Personnalisation avant lancement

Remplacez les photos Unsplash, les liens sociaux, les horaires, la zone de déplacement et les mentions légales de démonstration dans `public/`. Le nom de marque est « Zkr Mobile Kutz », et la zone affichée est Montréal, Rive-Sud et Rive-Nord. Renseignez aussi `BUSINESS_NAME=Zkr Mobile Kutz` dans Vercel. Le champ d’adresse est prêt pour une intégration Google Places, mais aucune clé Google n’est utilisée actuellement.

Après publication, testez une réservation sur le domaine de production et vérifiez les journaux Vercel ainsi que la ligne créée dans Neon. En mode d’essai Twilio, les numéros destinataires doivent souvent être vérifiés au préalable.
