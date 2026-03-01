const fs = require('fs');
const path = require('path');

describe('Firestore rules', () => {
    const rulesPath = path.resolve(__dirname, '..', '..', 'firestore.rules');

    test('firestore.rules file exists', () => {
        expect(fs.existsSync(rulesPath)).toBe(true);
    });

    test('rules include expected core access patterns', () => {
        const rules = fs.readFileSync(rulesPath, 'utf8');

        expect(rules).toContain("rules_version = '2';");
        expect(rules).toContain('match /users/{userId}');
        expect(rules).toContain('match /bots/{botId}');
        expect(rules).toContain('match /faqs/{faqId}');
        expect(rules).toContain('allow read: if true;');
        expect(rules).toContain('match /{document=**}');
        expect(rules).toContain('allow read, write: if false;');
    });
});
