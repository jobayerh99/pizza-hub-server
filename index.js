import express from 'express'
import cors from 'cors'
import { MongoClient } from 'mongodb';


const app = express();
const port = process.env.PORT || 5000;

// middlewars
app.use(express.json())
app.use(cors)

app.get('/', (req, res) => {
    res.send('Hello World!');
});

app.listen(port, () => {
    console.log(`Example app listening on port ${port}`);
});